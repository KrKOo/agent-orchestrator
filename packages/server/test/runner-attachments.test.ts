// A task's attachments for the runner holding one of its runs (issue #157): `GET /runner/runs/:runId/attachments`
// and `GET /runner/runs/:runId/attachments/:attachmentId`. The downloads are verified against a real loopback
// `Bun.serve`, as in `main.ts`: `app.request()` has no server, so it cannot show the `Content-Length` Bun sends
// for a streamed file, nor what a `Range` header does on the wire.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type Stats, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateTaskBody, type TaskRow } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { AttachmentService, type StagedAttachment } from "../src/attachments";
import { JSON_BODY_MAX_BYTES } from "../src/api/util";
import { createMcpToken } from "../src/auth/mcp-tokens";
import { SESSION_COOKIE, signSession, upsertUser } from "../src/auth/session";
import { createApp } from "../src/app";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { addRun, caps, connectRunner, testDeps } from "./helpers";

const { runs, taskAttachments } = schema;
const MIB = 1024 ** 2;

/**
 * A loopback server per test: the real `Bun.serve` request path with the options `main.ts` sets, so a test sees what
 * production serves. `idleTimeout` is Bun's default there; a test may start a server with another one to show what
 * the default does.
 */
async function serve(deps: AppDeps, idleTimeout?: number) {
  const app = createApp(deps);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: Math.max(JSON_BODY_MAX_BYTES, deps.config.attachments.maxFileBytes + 1),
    ...(idleTimeout === undefined ? {} : { idleTimeout }),
    fetch: app.fetch,
  });
  await deps.attachments.init();
  return {
    url: (path = "") => `http://127.0.0.1:${server.port}${path}`,
    close: () => server.stop(true),
  };
}

/**
 * Descriptors the process holds on files under `dir`, the test's data directory: the attachment a download reads and
 * anything else a route keeps open there. A finished download must leave none; sockets, pipes, Bun's anon_inodes and
 * the memfd of the test runner are not under `dir` and are not counted, and the descriptor `readdirSync` holds while
 * it lists cannot be read and is skipped, so the count does not move with the listing itself.
 */
function openUnder(dir: string): number {
  let count = 0;
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      if (readlinkSync(`/proc/self/fd/${fd}`).startsWith(dir)) count++;
    } catch {
      // Closed or unreadable (the listing's own descriptor): not a file this process holds.
    }
  }
  return count;
}

/** Loopback requests must not be routed through a proxy (`attachments.test.ts` does the same). */
function loopbackOffProxy(): () => void {
  const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1,localhost,host.docker.internal";
  return () => {
    for (const name of ["NO_PROXY", "no_proxy"] as const) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  };
}

/** A chunked body of `total` bytes, zero bytes, in `chunk` sized chunks (no allocation of the whole). */
function zeroBytes(total: number, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= total) return controller.close();
      const n = Math.min(chunk, total - sent);
      controller.enqueue(new Uint8Array(n));
      sent += n;
    },
  });
}

/** The request headers of the runner `id`, whose token is its id (`addRunner`). */
const auth = (id: string): Record<string, string> => ({ authorization: `Bearer ${id}` });

/** What the list route answers, as the web of a type: only id, name and size. */
interface Listed { attachments: { id: string; name: string; size: number }[] }

let dir: string;
let deps: AppDeps;
let server: { url: (path?: string) => string; close: () => void } | undefined;
let restoreProxy: () => void;

/**
 * A task with the given files, created through the service the REST route uses (so the claim is the real one).
 * Files are `[name, bytes]`; an empty `Uint8Array` is an empty file. Returns the task and the attachments as the
 * list route should show them, in staging order.
 */
async function taskWith(
  files: [string, Uint8Array][],
  opts: { createdBy?: string | null } = {},
  on: AppDeps = deps,
): Promise<{ task: TaskRow; attachments: Listed["attachments"] }> {
  const staged: StagedAttachment[] = [];
  for (const [name, bytes] of files) {
    staged.push(
      await on.attachments.stage({
        stream: bytes.byteLength === 0 ? null : new Blob([bytes.buffer.slice(0) as ArrayBuffer]).stream(),
        name,
        ownerUserId: opts.createdBy ?? null,
        contentLength: bytes.byteLength,
      }),
    );
  }
  const task = on.tasks.create(
    CreateTaskBody.parse({ title: "T", message: "go", settings: settingsFor(), attachmentIds: staged.map((s) => s.id) }),
    opts.createdBy ?? null,
  );
  return { task, attachments: staged.map(({ id, name, size }) => ({ id, name, size })) };
}

/** A task body through the validation the REST route applies (`CreateTaskBody`), then the service the route calls. */
function createTask(attachmentIds: string[]): TaskRow {
  return deps.tasks.create(CreateTaskBody.parse({ title: "T", message: "go", settings: settingsFor(), attachmentIds }), null);
}

/** The loopback server's URL for `path`; every suite starts one before its tests. */
function url(path = ""): string {
  if (!server) throw new Error("server not started");
  return server.url(path);
}

function settingsFor() {
  return {
    repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
    interventions: "manager",
    merge: "auto",
    autoMergeFinal: false,
    managerModels: { model: "anthropic/claude-sonnet-4-5" },
    allowNetworkModes: ["gateway_only", "allowlist"],
    maxParallelRuns: 3,
  };
}

/**
 * A run of `task` held by runner `runnerId`: `assigned` by default (what the scheduler writes when it assigns).
 * A manager or a worker, owner-trust, so it is exactly what the routes serve.
 */
function heldRun(task: TaskRow, runnerId: string, over: Partial<typeof schema.runs.$inferInsert> = {}): string {
  return addRun(deps, {
    taskId: task.id,
    role: "worker",
    status: "assigned",
    runnerId,
    trust: "owner",
    ...over,
  });
}

/** The manager run the task's creation started, now held by `runnerId`, `assigned` (as the scheduler sets it) or `running`. */
function heldManager(task: TaskRow, runnerId: string, status: "assigned" | "running" = "assigned"): string {
  const run = deps.db.select().from(runs).where(eq(runs.id, task.managerRunId!)).get()!;
  deps.db.update(runs).set({ status, runnerId }).where(eq(runs.id, run.id)).run();
  return run.id;
}

const list = (runId: string, runnerId: string, headers: Record<string, string> = {}) =>
  fetch(url(`/runner/runs/${runId}/attachments`), { headers: { ...auth(runnerId), ...headers } });
const file = (runId: string, attachmentId: string, runnerId: string, headers: Record<string, string> = {}) =>
  fetch(url(`/runner/runs/${runId}/attachments/${attachmentId}`), { headers: { ...auth(runnerId), ...headers } });

beforeEach(() => {
  restoreProxy = loopbackOffProxy();
  dir = mkdtempSync(join(tmpdir(), "runner-attachments-"));
  deps = testDeps({ config: { dataDir: dir } });
  server = undefined;
});

afterEach(() => {
  server?.close();
  deps.attachments.stop();
  rmSync(dir, { recursive: true, force: true });
  restoreProxy();
});

describe("runner attachment routes", () => {
  beforeEach(async () => {
    server = await serve(deps);
  });

  test("a manager and a worker of the task both list its files: id, name and size only, in staging order", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const bytes = new Uint8Array([1, 2, 3]);
    // A legal name for the empty file, as a real upload names it (`parseAttachmentName` refuses an empty one).
    const { task, attachments } = await taskWith([
      ["notes.txt", bytes],
      ["empty.bin", new Uint8Array(0)],
    ]);
    const manager = heldManager(task, runner, "running");
    const worker = heldRun(task, runner, { role: "worker" });
    for (const runId of [manager, worker]) {
      const res = await list(runId, runner);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Listed;
      expect(body).toEqual({ attachments });
      expect(Object.keys(body.attachments[0]!).sort()).toEqual(["id", "name", "size"]);
      // Both roles read the file itself too: the manager while running, the worker while assigned.
      expect(new Uint8Array(await (await file(runId, attachments[0]!.id, runner)).arrayBuffer())).toEqual(bytes);
    }
  });

  test("a role-less or anomalous owner row with a taskId is not found for listing or bytes", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([["f.bin", new Uint8Array([9])]]);
    const id = attachments[0]!.id;
    // Valid manager and child runs of the same task still read it.
    for (const runId of [heldManager(task, runner), heldRun(task, runner)]) {
      expect((await list(runId, runner)).status).toBe(200);
      expect((await file(runId, id, runner)).status).toBe(200);
    }
    // Defense in depth: taskId alone does not grant access without a valid task role.
    const roleless = heldRun(task, runner, { role: null });
    const anomalous = heldRun(task, runner);
    deps.db.update(runs).set({ role: "bot" as "worker" }).where(eq(runs.id, anomalous)).run();
    for (const runId of [roleless, anomalous]) {
      expect((await list(runId, runner)).status).toBe(404);
      expect((await file(runId, id, runner)).status).toBe(404);
    }
  });

  test("a task without files lists none", async () => {
    const { task } = await taskWith([]);
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const res = await list(heldRun(task, runner), runner);
    expect(res.status).toBe(200);
    expect((await res.json()) as Listed).toEqual({ attachments: [] });
  });

  test("the bytes are served raw with an exact Content-Length, also for an empty file", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    // Every byte value, including NUL, CR, LF, 0xff and an invalid UTF-8 sequence.
    const binary = new Uint8Array(1024 * 1024 + 7);
    for (let i = 0; i < binary.length; i++) binary[i] = (i * 7 + 3) & 0xff;
    const { task, attachments } = await taskWith([
      ["bin.bin", binary],
      ["empty.bin", new Uint8Array(0)],
    ]);
    const runId = heldRun(task, runner);
    for (const [i, expected] of [binary, new Uint8Array(0)].entries()) {
      const res = await file(runId, attachments[i]!.id, runner);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      // Bun derives the length from the file it streams; this pins that it does, and for 0 too.
      expect(res.headers.get("content-length")).toBe(String(expected.byteLength));
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-disposition")).toBe("attachment");
      const got = new Uint8Array(await res.arrayBuffer());
      expect(got.byteLength).toBe(expected.byteLength);
      expect(got).toEqual(expected);
    }
  });

  test("a file name is returned as it was sent, twice for two files with the same name", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([
      ["same.bin", new Uint8Array([1])],
      ["same.bin", new Uint8Array([2, 2])],
      ["é中🙂.txt", new Uint8Array([3])],
    ]);
    const runId = heldRun(task, runner);
    const body = (await (await list(runId, runner)).json()) as Listed;
    expect(body.attachments).toEqual(attachments);
    expect(body.attachments.map((a) => a.name)).toEqual(["same.bin", "same.bin", "é中🙂.txt"]);
    // Each id is its own file.
    for (const a of body.attachments) {
      expect(new Uint8Array(await (await file(runId, a.id, runner)).arrayBuffer())).toEqual(
        new Uint8Array(await Bun.file(join(dir, "attachments", a.id)).arrayBuffer()),
      );
    }
    expect(body.attachments[0]!.id).not.toBe(body.attachments[1]!.id);
  });

  test("a Range header never yields a part: the whole file comes, or nothing", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const bytes = new Uint8Array(64 * 1024).fill(0xab);
    const { task, attachments } = await taskWith([["r.bin", bytes]]);
    const runId = heldRun(task, runner);
    // Bun.serve answers a `Range` itself with a `206` and a part of the body, for any response; the route refuses
    // the request first, so a client can never get a part. Refused before the token is even looked at.
    for (const range of ["bytes=0-9", "bytes=-5", "bytes=10-", "bytes=99999999-", "bytes=0-0,5-9", "bytes=abc", "items=0-1"]) {
      const res = await file(runId, attachments[0]!.id, runner, { range });
      expect(res.status).toBe(416);
      expect(res.headers.get("content-range")).toBeNull();
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    }
    expect((await file(runId, attachments[0]!.id, "not-a-runner", { range: "bytes=0-9" })).status).toBe(416);
    // Without a `Range`, the whole file.
    const whole = await file(runId, attachments[0]!.id, runner);
    expect(whole.status).toBe(200);
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes);
  });

  test("a 96 MiB file is served byte-exact with its exact Content-Length", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    // Well past any socket buffer and over the 64 MiB body limit. The server streams it from disk (a `Bun.file`
    // response); what is asserted here is the bytes and the length, not memory use: no threshold on RSS is stable.
    const total = 96 * MIB;
    const path = join(dir, "big-source.bin");
    const hash = createHash("sha256");
    const pattern = new Uint8Array(MIB);
    for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 31 + (i >> 8)) & 0xff;
    {
      const handle = Bun.file(path).writer();
      for (let written = 0; written < total; written += MIB) {
        pattern[written % MIB] = written % 251;
        hash.update(pattern);
        await handle.write(pattern);
      }
      await handle.end();
    }
    const expected = hash.digest("hex");
    const staged = await deps.attachments.stage({ stream: Bun.file(path).stream(), name: "big.bin", ownerUserId: null, contentLength: total });
    const task = createTask([staged.id]);
    const runId = heldRun(task, runner);
    const res = await file(runId, staged.id, runner);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(total));
    // Read at the client's pace, digesting chunk by chunk: never the file in memory at once. The consumer yields to
    // the event loop between chunks instead of sleeping: what is tested is the server holding back while the client
    // has not read the rest, which needs no wall-clock delay to show.
    const digest = createHash("sha256");
    let got = 0;
    const reader = res.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      digest.update(value);
      got += value.byteLength;
      await Promise.resolve();
    }
    expect(got).toBe(total);
    expect(digest.digest("hex")).toBe(expected);
  });

  test("a client that hangs up mid-download leaves the server serving", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const total = 32 * MIB;
    const path = join(dir, "hangup.bin");
    const staged = await deps.attachments.stage({ stream: zeroBytes(total), name: "h.bin", ownerUserId: null, contentLength: total });
    const task = createTask([staged.id]);
    const runId = heldRun(task, runner);
    const controller = new AbortController();
    const res = await fetch(url(`/runner/runs/${runId}/attachments/${staged.id}`), {
      headers: auth(runner),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let got = 0;
    while (got < 4 * MIB) got += (await reader.read()).value!.byteLength;
    // The client goes away mid-body.
    controller.abort();
    await reader.cancel().catch(() => {});
    // The stored file is untouched by the abandoned download, and the same file downloads whole afterwards.
    expect(statSync(join(dir, "attachments", staged.id)).size).toBe(total);
    const again = await file(runId, staged.id, runner);
    expect(again.status).toBe(200);
    expect((await again.arrayBuffer()).byteLength).toBe(total);
  });

  test("a missing file or one of another size is not served, and the answer names neither a path nor an id", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([
      ["gone.bin", new Uint8Array([1, 2, 3])],
      ["short.bin", new Uint8Array([1, 2, 3])],
    ]);
    const runId = heldRun(task, runner);
    const [gone, short] = attachments;
    rmSync(join(dir, "attachments", gone!.id));
    writeFileSync(join(dir, "attachments", short!.id), new Uint8Array([1]));
    for (const a of [gone!, short!]) {
      const res = await file(runId, a.id, runner);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain(dir);
      expect(text).not.toContain(a.id);
      expect(JSON.parse(text)).toEqual({ error: "Attachment not available" });
    }
    // The row stays: the task keeps its record, nothing here writes.
    expect(deps.db.select().from(taskAttachments).all().map((r) => r.id).sort()).toEqual([gone!.id, short!.id].sort());
  });

  test("a file replaced after its size was checked is served as it was, never as its replacement", async () => {
    // The route checks the size and then streams: if those were two opens of the path, a file replaced in between
    // would be served as the replacement, unchecked. The service opens once and streams from that same descriptor.
    // The swap happens right after the size was read from the open descriptor, before the body is read from it:
    // exactly the window in which a second open of the path would pick up the replacement.
    const original = new Uint8Array([1, 2, 3, 4, 5]);
    const replacement = new Uint8Array(4096).fill(0xab);
    let swapped = false;
    deps.attachments = new AttachmentService({
      db: deps.db,
      config: deps.config.attachments,
      dataDir: dir,
      openFile: async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        if (flags !== "r") return handle;
        // Right after the service reads the size, the path is replaced by a rename: a new inode, as a real
        // replacement would be, so the open descriptor still sees the old one. (A write into the same inode is the
        // next test.) The replacement is written beside the file under its own name first, so only the rename
        // happens at the moment of the check.
        // The original, bound before it is replaced; the overloads of `FileHandle.stat` are kept by the cast.
        const realStat: () => Promise<Stats> = handle.stat.bind(handle) as () => Promise<Stats>;
        handle.stat = (async () => {
          const st = await realStat();
          if (!swapped) {
            swapped = true;
            writeFileSync(`${path}.replacement`, replacement);
            renameSync(`${path}.replacement`, path);
          }
          return st;
        }) as typeof handle.stat;
        return handle;
      },
    });
    server?.close();
    server = await serve(deps);
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([["stable.bin", original]]);
    const runId = heldRun(task, runner);
    const res = await file(runId, attachments[0]!.id, runner);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(original.byteLength));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(original);
    expect(swapped).toBe(true);
  });

  test("a file changed in place is refused when either size read sees the change", async () => {
    // A write into the same inode is what no open descriptor can pin (measured on Bun 1.4.4): Bun takes the
    // `Content-Length` it sends from its own `fstat` of the file when it starts sending. `fileOf` reads the size
    // twice, from the verified descriptor and then from the file Bun will send, and refuses the file when either read
    // differs from the record. Each read is covered here with the change landing right after the one before it,
    // through the `openFile` seam the rename test uses; the one window left, after the second read and before Bun's
    // own, is what the last part pins, as the limit it is.
    const bytes = (values: number[]) => new Uint8Array(new Uint8Array(values).buffer as ArrayBuffer);
    const original = bytes([1, 2, 3, 4, 5]);
    const appended = bytes([1, 2, 3, 4, 5, 9, 9, 9]);
    const truncated = bytes([1, 2]);
    const refused = async (runId: string, id: string, runner: string) => {
      const res = await file(runId, id, runner);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain(dir);
      expect(text).not.toContain(id);
      expect(JSON.parse(text)).toEqual({ error: "Attachment not available" });
    };
    /**
     * A service whose `openFile` changes the file in place around the read of its size from the descriptor: before
     * it, so the first read sees the change, or after it, so only the second read (of the file Bun will send) can.
     */
    type Change = (path: string) => void;
    const serviceWith = (when: "before" | "after", change: Change) =>
      new AttachmentService({
        db: deps.db,
        config: deps.config.attachments,
        dataDir: dir,
        openFile: async (path, flags, mode) => {
          const handle = await open(path, flags, mode);
          if (flags !== "r") return handle;
          // The overloads of `FileHandle.stat` are kept by the cast.
          const realStat: () => Promise<Stats> = handle.stat.bind(handle) as () => Promise<Stats>;
          handle.stat = (async () => {
            // The path `fileOf` passes on is the string `pathOf` built; `open` types it wider.
            const target = String(path);
            if (when === "before") change(target);
            const st = await realStat();
            if (when === "after") change(target);
            return st;
          }) as typeof handle.stat;
          return handle;
        },
      });
    const changes: [string, Change, Uint8Array<ArrayBuffer>][] = [
      ["appended", (p) => writeFileSync(p, appended), appended],
      ["truncated", (p) => writeFileSync(p, truncated), truncated],
    ];
    for (const [name, change, expected] of changes) {
      // `staged` is reused for every read: `createTask` claims it once, so each read gets its own task below.
      const { task, attachments } = await taskWith([["f.bin", original]]);
      const id = attachments[0]!.id;
      for (const when of ["before", "after"] as const) {
        // Restored before each read: the change of the one before must not be what the next read sees.
        writeFileSync(join(dir, "attachments", id), original);
        const runner = `runner-${name}-${when}`;
        connectRunner(deps, runner, caps());
        const runId = heldRun(task, runner);
        deps.attachments = serviceWith(when, change);
        server?.close();
        server = await serve(deps);
        await refused(runId, id, runner);
        expect(new Uint8Array(readFileSync(join(dir, "attachments", id)))).toEqual(expected);
      }
    }
    // A write into the same inode after the second size read, between it and Bun's own `fstat`, is the one window no
    // size read can see; what the server does and does not guarantee there is documented at `fileOf`, and not
    // asserted here: it is a limit, not a contract to pin.
  });

  // Descriptor counts are read from `/proc/self/fd`, which exists on Linux only (CI runs on Linux).
  const linux = process.platform === "linux";

  /**
   * The descriptors this process holds on files under `dir`, after they have settled: sampled until two samples a
   * macrotask apart agree, since Bun closes its own download descriptor and the route the verified one shortly
   * after a response, and a sample taken in between would be a transient. Sockets, pipes, Bun's anon_inodes and the
   * memfd of the test runner are not under `dir` and are not counted, and the descriptor `readdirSync` holds while
   * it lists cannot be read and is skipped, so the count does not move with the listing itself.
   */
  async function settledOpenUnder(dir: string): Promise<number> {
    let previous = -1;
    for (let i = 0; i < 100; i++) {
      const count = openUnder(dir);
      if (count === previous) return count;
      previous = count;
      await Bun.sleep(10);
    }
    return previous;
  }

  /** Streams `res` to a byte counter: the body is never held, whatever its size. */
  async function sizeOf(res: Response): Promise<number> {
    let size = 0;
    for await (const chunk of res.body!) size += chunk.byteLength;
    return size;
  }

  // Small on purpose: what is under test is descriptor release, which does not depend on the body's size, and 61
  // downloads of this run in a fraction of the time 64 MiB ones would (large bodies are covered by the 96 MiB test).
  // Larger than a socket buffer, so a descriptor is observable while a download is under way.
  const LIFECYCLE_FILE = 2 * MIB;

  test.skipIf(!linux)("every download releases its descriptors: 30 finished downloads leave the count where it was", async () => {
    // Bun.serve gives no signal when a `Bun.file` body has been sent (checked on Bun 1.4.4), and a `Bun.file` bound
    // to the verified descriptor is read from it until the body is sent, so a route that returns one holds a
    // descriptor per finished download until the service stops. The route returns the descriptor as `/dev/fd/<fd>`
    // instead, which Bun opens for itself when it starts sending and closes when done, and closes the verified one
    // one turn after the response was returned (see `fileOf`). A manager and its workers fetch the task's files again
    // and again; this pins that nothing is held per download, by the count of descriptors before any and after 30 of
    // them, at rest.
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([["again.bin", new Uint8Array(LIFECYCLE_FILE).fill(7)]]);
    const runId = heldRun(task, runner);
    const resting = await settledOpenUnder(dir);
    for (let i = 0; i < 30; i++) {
      const res = await file(runId, attachments[0]!.id, runner);
      expect(res.status).toBe(200);
      expect(await sizeOf(res)).toBe(LIFECYCLE_FILE);
    }
    expect(await settledOpenUnder(dir)).toBe(resting);
    // The same with downloads at once, which share the event loop's turns.
    const atOnce = await Promise.all(
      Array.from({ length: 30 }, async () => {
        const res = await file(runId, attachments[0]!.id, runner);
        return [res.status, await sizeOf(res)] as const;
      }),
    );
    expect(atOnce.every(([status, size]) => status === 200 && size === LIFECYCLE_FILE)).toBe(true);
    expect(await settledOpenUnder(dir)).toBe(resting);
    // A download the client abandons releases its descriptors the same way (Bun fails its own send and closes).
    const controller = new AbortController();
    const res = await fetch(url(`/runner/runs/${runId}/attachments/${attachments[0]!.id}`), { headers: auth(runner), signal: controller.signal });
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.cancel().catch(() => {});
    expect(await settledOpenUnder(dir)).toBe(resting);
  }, 30_000);

  test.skipIf(!linux)("a download a client abandons releases its descriptors; the server keeps serving", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([["again.bin", new Uint8Array(LIFECYCLE_FILE).fill(7)]]);
    const runId = heldRun(task, runner);
    const resting = await settledOpenUnder(dir);
    const held: { reader: ReadableStreamDefaultReader<Uint8Array>; controller: AbortController }[] = [];
    for (let i = 0; i < 2; i++) {
      const controller = new AbortController();
      const res = await fetch(url(`/runner/runs/${runId}/attachments/${attachments[0]!.id}`), { headers: auth(runner), signal: controller.signal });
      const reader = res.body!.getReader();
      await reader.read();
      held.push({ reader, controller });
    }
    for (const { reader, controller } of held) {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    expect(await settledOpenUnder(dir)).toBe(resting);
    // The stored file is untouched by the abandoned downloads, and the same file downloads whole afterwards.
    expect(statSync(join(dir, "attachments", attachments[0]!.id)).size).toBe(LIFECYCLE_FILE);
    const again = await file(runId, attachments[0]!.id, runner);
    expect(again.status).toBe(200);
    expect(await sizeOf(again)).toBe(LIFECYCLE_FILE);
  });
});

describe("runner attachment scope", () => {
  beforeEach(async () => {
    server = await serve(deps);
  });

  test("no runner token, a bad one, a cookie, a query token and auth-none are all refused alike", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([["f.bin", new Uint8Array([9])]]);
    const runId = heldRun(task, runner);
    const id = attachments[0]!.id;
    const attempt = (headers: Record<string, string>) => fetch(url(`/runner/runs/${runId}/attachments`), { headers });
    expect((await fetch(url(`/runner/runs/${runId}/attachments`))).status).toBe(404);
    expect((await attempt({ authorization: "Bearer nope" })).status).toBe(404);
    expect((await attempt({ authorization: `Bearer ${runner} extra` })).status).toBe(404);
    expect((await attempt({ authorization: `Basic ${runner}` })).status).toBe(404);
    // A session cookie is not a runner credential, with or without a token beside it.
    expect((await attempt({ cookie: `orch_session=${runner}` })).status).toBe(404);
    expect((await attempt({ cookie: `orch_session=${runner}`, authorization: `Bearer ${runner}` })).status).toBe(200);
    // A genuine MCP token (minted through the server's own store, valid on `/mcp`) is not a runner token, alone or
    // beside one; a made-up token proves nothing, so this one is real. Both routes refuse it alike.
    const mcpToken = createMcpToken(deps, null, { name: "probe" }).token;
    const mcpHeaders: Record<string, string>[] = [{ authorization: `Bearer ${mcpToken}` }, { authorization: `Bearer ${mcpToken}`, cookie: `orch_session=${runner}` }];
    for (const headers of mcpHeaders) {
      expect((await attempt(headers)).status).toBe(404);
      expect((await fetch(url(`/runner/runs/${runId}/attachments/${id}`), { headers })).status).toBe(404);
    }
    expect((await fetch(url(`/runner/runs/${runId}/attachments?token=${runner}`))).status).toBe(404);
    expect((await fetch(url(`/runner/runs/${runId}/attachments?runner=${runner}`))).status).toBe(404);
    // The file route refuses the same requests.
    expect((await fetch(url(`/runner/runs/${runId}/attachments/${id}`))).status).toBe(404);
    expect((await fetch(url(`/runner/runs/${runId}/attachments/${id}`), { headers: { authorization: "Bearer nope" } })).status).toBe(404);
  });

  test("a genuine signed session is not a runner credential", async () => {
    // A session exists only with a login mode, so this runs on a server of its own in GitHub mode (the pattern of
    // `attachments.test.ts`); the signed cookie is then one the server itself would accept on `/api/*`.
    const SECRET = "s".repeat(40);
    const ALICE = { id: "1001", login: "alice" };
    // No GitHub credentials are read (`auth.test.ts` does the same): the key file is never opened.
    const sessionDeps = testDeps({
      config: {
        dataDir: dir,
        auth: { mode: "github", allowedLogins: ["alice"], sessionSecret: SECRET },
        github: { kind: "app", appId: 1, privateKeyPath: "/nonexistent.pem", clientId: "cid", clientSecret: "csecret", webhookSecret: "whsec" },
      },
      credentials: { configured: false, tokenFor: async () => "x" },
    });
    const sessionServer = await serve(sessionDeps);
    try {
      const runner = "runner-a";
      connectRunner(sessionDeps, runner, caps());
      const { task, attachments } = await taskWith([["f.bin", new Uint8Array([9])]], {}, sessionDeps);
      const runId = addRun(sessionDeps, { taskId: task.id, role: "worker", status: "assigned", runnerId: runner, trust: "owner" });
      const id = attachments[0]!.id;
      const session = signSession(SECRET, ALICE);
      const cookie = `${SESSION_COOKIE}=${session}`;
      const list = (headers: Record<string, string>) => fetch(sessionServer.url(`/runner/runs/${runId}/attachments`), { headers });
      const file = (headers: Record<string, string>) => fetch(sessionServer.url(`/runner/runs/${runId}/attachments/${id}`), { headers });
      const sessionHeaders: Record<string, string>[] = [{ cookie }, { cookie, authorization: `Bearer ${runner}` }];
      for (const headers of sessionHeaders) {
        // The session is refused; with the runner token beside it, the runner token is what counts.
        expect((await list(headers)).status).toBe("cookie" in headers && headers.authorization === undefined ? 404 : 200);
        expect((await file(headers)).status).toBe("cookie" in headers && headers.authorization === undefined ? 404 : 200);
      }
      // The credentials are real, each on the endpoint that checks it: the session on `/api/*` (a session is its
      // user's row, which must exist), and an MCP token minted for that user on `/mcp`, where a runner token is
      // not accepted in a login mode (in `auth.mode === "none"`, `/mcp` is open to everyone and proves nothing).
      upsertUser(sessionDeps, ALICE);
      const me = await fetch(sessionServer.url("/api/me"), { headers: { cookie } });
      expect(me.status).toBe(200);
      expect(((await me.json()) as { user: { login: string } | null }).user?.login).toBe("alice");
      // `/api/me` is public and reports who is logged in: a runner token logs nobody in.
      const runnerMe = await fetch(sessionServer.url("/api/me"), { headers: { authorization: `Bearer ${runner}` } });
      expect(((await runnerMe.json()) as { user: { login: string } | null }).user).toBeNull();
      const mcpToken = createMcpToken(sessionDeps, ALICE.id, { name: "probe" }).token;
      const mcp = (headers: Record<string, string>) =>
        fetch(sessionServer.url("/mcp"), {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
      expect((await mcp({ authorization: `Bearer ${mcpToken}` })).status).toBe(200);
      expect((await mcp({ authorization: `Bearer ${runner}` })).status).toBe(401);
      // A genuine MCP token of a real user is not a runner credential either.
      expect((await list({ authorization: `Bearer ${mcpToken}` })).status).toBe(404);
      expect((await file({ authorization: `Bearer ${mcpToken}` })).status).toBe(404);
    } finally {
      sessionServer.close();
      sessionDeps.attachments.stop();
    }
  });

  test("a runner whose registration was deleted (token revoked) is refused", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([["f.bin", new Uint8Array([9])]]);
    const runId = heldRun(task, runner);
    expect((await list(runId, runner)).status).toBe(200);
    deps.db.delete(schema.runners).where(eq(schema.runners.id, runner)).run();
    expect((await list(runId, runner)).status).toBe(404);
    expect((await file(runId, attachments[0]!.id, runner)).status).toBe(404);
  });

  test("a foreign Origin is refused before anything is read", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task, attachments } = await taskWith([["f.bin", new Uint8Array([9])]]);
    const runId = heldRun(task, runner);
    const origin = "https://evil.test";
    expect((await list(runId, runner, { origin })).status).toBe(403);
    expect((await file(runId, attachments[0]!.id, runner, { origin })).status).toBe(403);
    // Also without a token: the refusal is the same, so a foreign page learns nothing from it.
    expect((await fetch(url(`/runner/runs/${runId}/attachments`), { headers: { origin } })).status).toBe(403);
    // The server's own Origin is fine, and so is none (a runner sends none).
    const own = deps.config.publicUrl;
    expect((await list(runId, runner, { origin: own })).status).toBe(200);
  });

  test("the wrong runner, an untrusted run, a run outside any task and a run not held are not found", async () => {
    const a = "runner-a";
    const b = "runner-b";
    connectRunner(deps, a, caps());
    connectRunner(deps, b, caps());
    const { task, attachments } = await taskWith([["f.bin", new Uint8Array([9])]]);
    const id = attachments[0]!.id;
    const held = heldRun(task, a);
    // Another runner, which holds runs of its own, may not read through this one's run.
    const ownRun = heldRun(task, b);
    expect((await list(held, b)).status).toBe(404);
    expect((await file(held, id, b)).status).toBe(404);
    // But its own run of the same task is fine: scope is the task, the holder is checked per run.
    expect((await list(ownRun, b)).status).toBe(200);
    // Untrusted, standalone, and each status a runner does not hold a run in.
    const refusals = [
      heldRun(task, a, { trust: "untrusted" }),
      heldRun(task, a, { status: "queued", runnerId: null }),
      heldRun(task, a, { status: "awaiting_approval", runnerId: null }),
      heldRun(task, a, { status: "succeeded" }),
      heldRun(task, a, { status: "failed" }),
      heldRun(task, a, { status: "cancelled" }),
      addRun(deps, { status: "assigned", runnerId: a, trust: "owner", taskId: null, role: null }),
      addRun(deps, { status: "assigned", runnerId: a, trust: "owner", taskId: null, role: "worker" }),
      heldRun(task, a, { role: null }),
    ];
    for (const runId of refusals) {
      expect((await list(runId, a)).status).toBe(404);
      expect((await file(runId, id, a)).status).toBe(404);
    }
    // `awaiting_input` is held: a worker waiting for an answer may still read its files.
    const waiting = heldRun(task, a, { status: "awaiting_input" });
    expect((await list(waiting, a)).status).toBe(200);
    const running = heldRun(task, a, { status: "running" });
    expect((await list(running, a)).status).toBe(200);
    // Unknown ids.
    expect((await list("01ARZ3NDEKTSV4RRFFQ69G5FAV", a)).status).toBe(404);
    expect((await file(held, "01ARZ3NDEKTSV4RRFFQ69G5FAV", a)).status).toBe(404);
    expect((await file(held, "../etc/passwd", a)).status).toBe(404);
  });

  test("the manager run the task's creation started is not served until a runner holds it", async () => {
    const { task, attachments } = await taskWith([["f.bin", new Uint8Array([9])]]);
    // Created `queued`, as a manager run is before the scheduler assigns it: no runner was online at creation,
    // so the scheduler had none to assign it to.
    const manager = deps.db.select().from(runs).where(eq(runs.id, task.managerRunId!)).get()!;
    expect(manager.status).toBe("queued");
    expect(manager.runnerId).toBeNull();
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    expect((await list(manager.id, runner)).status).toBe(404);
    expect((await file(manager.id, attachments[0]!.id, runner)).status).toBe(404);
  });

  test("another task's file, a staged file, an unknown id and the same owner's file are not found", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const first = await taskWith([["one.bin", new Uint8Array([1])]], { createdBy: "1001" });
    const second = await taskWith([["two.bin", new Uint8Array([2])]], { createdBy: "1001" });
    const staged = await deps.attachments.stage({ stream: new Blob([new Uint8Array([3])]).stream(), name: "staged.bin", ownerUserId: "1001", contentLength: 1 });
    const runId = heldRun(first.task, runner);
    const listBody = (await (await list(runId, runner)).json()) as Listed;
    expect(listBody.attachments.map((a) => a.id)).toEqual([first.attachments[0]!.id]);
    for (const id of [second.attachments[0]!.id, staged.id, "01ARZ3NDEKTSV4RRFFQ69G5FAV", "not-a-ulid"]) {
      expect((await file(runId, id, runner)).status).toBe(404);
      const body = await (await file(runId, id, runner)).text();
      expect(JSON.parse(body)).toEqual({ error: "Not found" });
    }
    // A run of the second task sees only that task's file, never the first task's.
    const otherRun = heldRun(second.task, runner);
    expect(((await (await list(otherRun, runner)).json()) as Listed).attachments.map((a) => a.id)).toEqual([second.attachments[0]!.id]);
    expect((await file(otherRun, first.attachments[0]!.id, runner)).status).toBe(404);
  });

  test("after the run ends, is reassigned or retried, the runner that held it is refused", async () => {
    const a = "runner-a";
    const b = "runner-b";
    connectRunner(deps, a, caps());
    connectRunner(deps, b, caps());
    const { task, attachments } = await taskWith([["f.bin", new Uint8Array([9])]]);
    const id = attachments[0]!.id;
    // Ends: the runner's final `run.status`, which keeps `runnerId` set (only a retry clears it).
    const ended = heldRun(task, a);
    expect((await list(ended, a)).status).toBe(200);
    deps.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, ended)).run();
    expect((await list(ended, a)).status).toBe(404);
    expect((await file(ended, id, a)).status).toBe(404);
    // Reassigned to another runner.
    const moved = heldRun(task, a);
    expect((await list(moved, a)).status).toBe(200);
    deps.db.update(runs).set({ runnerId: b }).where(eq(runs.id, moved)).run();
    expect((await list(moved, a)).status).toBe(404);
    expect((await file(moved, id, a)).status).toBe(404);
    expect((await list(moved, b)).status).toBe(200);
    // Retried: queued again with no runner (`RunService.retry`).
    const retried = heldRun(task, a);
    expect((await list(retried, a)).status).toBe(200);
    deps.db.update(runs).set({ status: "queued", runnerId: null }).where(eq(runs.id, retried)).run();
    expect((await list(retried, a)).status).toBe(404);
    expect((await file(retried, id, a)).status).toBe(404);
  });

  test("the routes are outside the browser API: no session, and the SPA fallback does not swallow them", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    const { task } = await taskWith([]);
    const runId = heldRun(task, runner);
    // A logged-in browser session is not what these take.
    const res = await fetch(url(`/runner/runs/${runId}/attachments`), { headers: { cookie: "orch_session=x" } });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe("application/json");
    // Other methods are not found, as elsewhere under `/runner/*`.
    expect((await fetch(url(`/runner/runs/${runId}/attachments`), { method: "POST", headers: auth(runner) })).status).toBe(404);
    expect((await fetch(url(`/runner/runs/${runId}/attachments`), { method: "DELETE", headers: auth(runner) })).status).toBe(404);
    // A path beyond the routes hits the `/runner/*` catch-all, never the SPA's `index.html`, with or without a token.
    for (const headers of [auth(runner), {}]) {
      const deep = await fetch(url(`/runner/runs/${runId}/attachments/x/y`), { headers });
      expect(deep.status).toBe(404);
      expect(deep.headers.get("content-type")).toBe("application/json");
      expect(await deep.json()).toEqual({ error: "Not found" });
    }
  });
});

describe("a slow reader of a task's attachment", () => {
  /**
   * Reads the first chunk of the file, leaves the reader idle for `pauseMs`, then reads to the end. Reports how
   * many bytes arrived and whether the connection was reset in between.
   */
  async function stalledRead(base: string, runId: string, attachmentId: string, runner: string, pauseMs: number) {
    const res = await fetch(`${base}/runner/runs/${runId}/attachments/${attachmentId}`, { headers: auth(runner) });
    const reader = res.body!.getReader();
    const first = await reader.read();
    let got = first.value?.byteLength ?? 0;
    // A real pause is the one way to exercise Bun's socket timer: it is the platform's clock, not a JS timer, so
    // fake timers cannot move it. Kept to a few seconds; what is under test is a timeout.
    await Bun.sleep(pauseMs);
    let reset = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.byteLength;
      }
    } catch {
      reset = true;
    }
    return { got, reset };
  }

  test("a reader that pauses past the idle window keeps its download and gets the whole file", async () => {
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    // This suite starts its own servers below; the storage directory is what `init` makes.
    await deps.attachments.init();
    const total = 24 * MIB;
    const staged = await deps.attachments.stage({ stream: zeroBytes(total), name: "slow.bin", ownerUserId: null, contentLength: total });
    const task = createTask([staged.id]);
    const runId = heldRun(task, runner);
    // Bun.serve closes a request that is silent for its `idleTimeout` (10 s by default), and for a `Bun.file` body
    // it cuts an idle reader off even with the per-request timeout lifted before the response is returned (measured on
    // Bun 1.4.4). The route lifts it one turn after the response was returned instead, which Bun honours, so a runner
    // that reads a multi-GiB file through a slow sandbox disk, or stalls, is not reset. A real pause is the one way to
    // exercise Bun's socket timer: it is the platform's clock, not a JS timer, so fake timers cannot move it. The
    // pause is past the default window the server runs with in production, hence the 30 s at the end.
    const steady = await serve(deps);
    try {
      const slow = await stalledRead(steady.url(), runId, staged.id, runner, 12_000);
      expect(slow.reset).toBe(false);
      expect(slow.got).toBe(total);
    } finally {
      steady.close();
    }
    // That the pause was long enough to cut a reader the route leaves to the default: the same route on a server
    // whose idle window is 1 s, and a pause Bun's coarse timer certainly cuts (measured on Bun 1.4.4: 2 s is not,
    // 4 s is), still completes, so it is the route that keeps the reader alive and not the pause being too short.
    const cutting = await serve(deps, 1);
    try {
      const kept = await stalledRead(cutting.url(), runId, staged.id, runner, 4000);
      expect(kept.reset).toBe(false);
      expect(kept.got).toBe(total);
    } finally {
      cutting.close();
    }
    // What Bun does to an idle reader of a `Bun.file` body without the route's lift, for the record: the server's
    // default cut, with a reset mid-body and fewer bytes than the file, never a short body that looks complete.
    const plain = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 1,
      fetch: () => new Response(Bun.file(join(dir, "attachments", staged.id)), { headers: { "Content-Type": "application/octet-stream" } }),
    });
    try {
      const cut = await stalledRead(`http://127.0.0.1:${plain.port}`, runId, staged.id, runner, 4000);
      expect(cut.reset).toBe(true);
      expect(cut.got).toBeLessThan(total);
    } finally {
      plain.stop(true);
    }
  }, 60_000);
});

describe("runner attachment limits", () => {
  test("the task's files are what creation limited: at most 20 per task", async () => {
    server = await serve(deps);
    const runner = "runner-a";
    connectRunner(deps, runner, caps());
    // One at a time: a owner has at most `maxConcurrentUploads` uploads in flight, as in the browser.
    const many: StagedAttachment[] = [];
    for (let i = 0; i < 21; i++) {
      many.push(await deps.attachments.stage({ stream: new Blob([new Uint8Array([i])]).stream(), name: `f${i}.bin`, ownerUserId: null, contentLength: 1 }));
    }
    const created = createTask(many.slice(0, 20).map((s) => s.id));
    const runId = heldRun(created, runner);
    expect(((await (await list(runId, runner)).json()) as Listed).attachments).toHaveLength(20);
    // The 21st stays staged: creation refuses it, and the list never shows it.
    expect((await file(runId, many[20]!.id, runner)).status).toBe(404);
    // Creation with all 21 is refused by the body every task is created through (`CreateTaskBody`), before any file
    // is claimed: the 21st stays staged (no task, not the created task's), and the 20 the first task claimed still
    // belong to that task alone. A refusal claims nothing.
    expect(() => createTask(many.map((s) => s.id))).toThrow();
    const taskOf = (id: string) => deps.db.select().from(taskAttachments).where(eq(taskAttachments.id, id)).get()!.taskId;
    expect(taskOf(many[20]!.id)).toBeNull();
    expect(deps.attachments.inTask(created.id, many[20]!.id)).toBeUndefined();
    for (const s of many.slice(0, 20)) expect(taskOf(s.id)).toBe(created.id);
    // The 21st is still the owner's to use: a later creation that keeps to the limit claims it, and only that task's
    // runs are served it.
    const later = createTask([many[20]!.id]);
    expect(taskOf(many[20]!.id)).toBe(later.id);
    expect(deps.attachments.inTask(later.id, many[20]!.id)).toBeDefined();
    const laterRun = heldRun(later, runner);
    expect(((await (await list(laterRun, runner)).json()) as Listed).attachments.map((a) => a.id)).toEqual([many[20]!.id]);
    expect((await file(laterRun, many[20]!.id, runner)).status).toBe(200);
    expect((await file(runId, many[20]!.id, runner)).status).toBe(404);
  });
});
