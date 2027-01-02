import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { open, stat as fsStat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { CreateTaskBody, type TaskRow } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { AttachmentService, parseAttachmentName, type StagedAttachment } from "../src/attachments";
import { JSON_BODY_MAX_BYTES } from "../src/api/util";
import { createApp } from "../src/app";
import { SESSION_COOKIE, signSession, upsertUser } from "../src/auth/session";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { testDeps } from "./helpers";

const { taskAttachments, tasks, runs } = schema;
const SECRET = "s".repeat(40);
/** GitHub login needs a GitHub App in the config (`parseServerConfig`); the key file is never read by these tests. */
const GITHUB_AUTH = {
  auth: { mode: "github", allowedLogins: ["alice", "bob"], sessionSecret: SECRET },
  github: { kind: "app", appId: 1, privateKeyPath: "/nonexistent.pem", clientId: "cid", clientSecret: "csecret", webhookSecret: "whsec" },
};
const ALICE = { id: "1001", login: "alice" };
const BOB = { id: "1002", login: "bob" };
const GIB = 1024 ** 3;

/**
 * A loopback server per test: the real `Bun.serve` request path (idle timeout, body limits), as in `main.ts`.
 * `bodyLimit` is Bun's (`maxRequestBodySize`): by default the same as `main.ts` sets, never below the JSON body
 * limit, so the service's own checks are what a test exercises when it raises it.
 */
async function serve(deps: AppDeps, bodyLimit = Math.max(JSON_BODY_MAX_BYTES, deps.config.attachments.maxFileBytes + 1)) {
  const app = createApp(deps);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: bodyLimit,
    fetch: app.fetch,
  });
  await deps.attachments.init();
  return {
    url: (path = "") => `http://127.0.0.1:${server.port}${path}`,
    close: () => server.stop(true),
  };
}

/** `ORCH_TEST_LARGE_DIR`: where the 1 GiB test writes; a disk-backed directory (not tmpfs) with room. */
const largeDir = process.env.ORCH_TEST_LARGE_DIR ?? join(import.meta.dir, "../../../data/large-upload-test");

/** A deterministic pseudo-random stream of `total` bytes in `chunk` sized chunks (no allocation of the whole). */
function bytesOf(total: number, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let sent = 0;
  let seed = 0x9e3779b9;
  return new ReadableStream({
    pull(controller) {
      if (sent >= total) return controller.close();
      const n = Math.min(chunk, total - sent);
      const buf = new Uint8Array(n);
      // xorshift: cheap, deterministic, every byte value occurs (binary fidelity).
      for (let i = 0; i < n; i++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        buf[i] = seed & 0xff;
      }
      sent += n;
      controller.enqueue(buf);
    },
  });
}

/** Digest of what `bytesOf(total)` yields, computed the same way without keeping it. */
async function digestOf(total: number): Promise<string> {
  const hash = createHash("sha256");
  const reader = bytesOf(total).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
  }
  return hash.digest("hex");
}

/**
 * Writes what `bytesOf(total)` yields to `path` and returns its digest, so a large upload's source is a file on disk
 * (uploaded with `Bun.file(path).stream()`). Piped with backpressure: the next chunk is generated once the previous
 * one is on its way to disk, so nothing of the file's size is ever held in memory.
 */
async function writeFixture(path: string, total: number): Promise<string> {
  const hash = createHash("sha256");
  const source = Readable.fromWeb(bytesOf(total, 1024 * 1024) as unknown as NodeReadableStream<Uint8Array>);
  await pipeline(source, createWriteStream(path));
  // The digest is taken from the file as it is read back in chunks, so it is the digest of what is on disk.
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Loopback requests must not be routed through a proxy the environment names (`HTTP_PROXY` with an empty
 * `NO_PROXY`), or the suite would answer 403 from the proxy rather than from the app. `git.test.ts` does the same.
 * Sets both variables and returns what restores them.
 */
function loopbackOffProxy(): () => void {
  const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1";
  return () => {
    for (const name of ["NO_PROXY", "no_proxy"] as const) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  };
}

/**
 * Polls `cond` until it holds (the server finished a write): the outcome is deterministic, the bound only stops a
 * hang from hiding the cause. Fails the test when the condition never comes.
 */
async function waitFor(cond: () => boolean, what = "condition"): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/**
 * A chunked body of `total` zero bytes that tells, when it has been fully handed to `fetch`, how many bytes the
 * server had put on disk by then: a buffered implementation has written nothing yet, a streaming one most of it.
 */
function observedUpload(total: number, chunk: number, serverFile: () => number) {
  let sent = 0;
  let onDiskWhenSent = -1;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= total) {
        onDiskWhenSent = serverFile();
        return controller.close();
      }
      controller.enqueue(new Uint8Array(chunk));
      sent += chunk;
    },
  });
  return { stream, onDiskWhenSent: () => onDiskWhenSent };
}

describe("Content-Disposition names", () => {
  test("RFC 5987 first, then the ASCII fallback, then a bare token", () => {
    expect(parseAttachmentName(`attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20(1).bin; filename="r.bin"`)).toBe("résumé (1).bin");
    expect(parseAttachmentName(`attachment; filename="a\\\"b.txt"`)).toBe('a"b.txt');
    expect(parseAttachmentName(`attachment; filename=plain.txt`)).toBe("plain.txt");
    expect(parseAttachmentName(`inline; filename*=utf-8''%E6%97%A5%E6%9C%AC.txt`)).toBe("日本.txt");
  });

  test("untrusted names: empty, too long, control characters, separators and relative paths are refused", () => {
    expect(parseAttachmentName(undefined)).toBeNull();
    expect(parseAttachmentName(`attachment; filename=""`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename*=UTF-8''`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename="${"x".repeat(256)}"`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename="${"x".repeat(255)}"`)).toHaveLength(255);
    expect(parseAttachmentName(`attachment; filename="a\u000ab.txt"`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename="a\u007fb.txt"`)).toBeNull();
    // A quoted-string backslash escapes the next character, whatever it is (RFC 2183); a control character cannot be smuggled in this way.
    expect(parseAttachmentName(`attachment; filename="a\\"b.txt"`)).toBe('a"b.txt');
    expect(parseAttachmentName(`attachment; filename="a\\nb.txt"`)).toBe("anb.txt");
    expect(parseAttachmentName(`attachment; filename*=UTF-8''a%0Ab.txt`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename="a/b.txt"`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename="a\\\\b.txt"`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename=".."`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename="."`)).toBeNull();
    expect(parseAttachmentName(`attachment; filename*=UTF-8''%zz`)).toBeNull();
    expect(parseAttachmentName(`attachment`)).toBeNull();
    // A separator in the fallback does not matter when the extended form names the file.
    expect(parseAttachmentName(`attachment; filename="a/b"; filename*=UTF-8''c.txt`)).toBe("c.txt");
  });
});

describe("staging files", () => {
  let dir: string;
  let deps: AppDeps;
  let server: Awaited<ReturnType<typeof serve>>;

  const upload = (data: BodyInit | null, headers: Record<string, string> = {}) =>
    fetch(server.url("/api/task-attachments"), {
      method: "POST",
      ...(data === null ? {} : { body: data, ...(data instanceof ReadableStream ? { duplex: "half" } : {}) }),
      headers: { "content-type": "application/octet-stream", ...headers },
    } as RequestInit);
  const named = (name: string, extra: Record<string, string> = {}) => ({
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}; filename="fallback.bin"`,
    ...extra,
  });
  const stagedRows = () => deps.db.select().from(taskAttachments).all();
  const files = () => readdirSync(join(dir, "attachments")).sort();
  const create = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(server.url("/api/tasks"), { method: "POST", body: JSON.stringify(body), headers: { "content-Type": "application/json", ...headers } });

  let restoreProxy = (): void => {};
  beforeEach(async () => {
    restoreProxy = loopbackOffProxy();
    dir = mkdtempSync(join(tmpdir(), "orch-att-"));
    deps = testDeps({ config: { dataDir: dir, attachments: { maxFileBytes: 1000, quotaBytes: 1500 } } });
    server = await serve(deps);
  });
  afterEach(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    restoreProxy();
  });

  test("stores arbitrary binary byte for byte with private permissions and only metadata in SQLite", async () => {
    const data = Buffer.alloc(700);
    for (let i = 0; i < data.length; i++) data[i] = (i * 7 + 3) & 0xff;
    const res = await upload(data, named("résumé (1).bin"));
    expect(res.status).toBe(201);
    const staged: StagedAttachment = await res.json();
    expect(staged).toMatchObject({ name: "résumé (1).bin", size: 700 });
    expect(staged.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    const stored = join(dir, "attachments", staged.id);
    expect(Buffer.compare(Buffer.from(readFileSync(stored)), data)).toBe(0);
    expect(statSync(stored).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "attachments")).mode & 0o777).toBe(0o700);
    const [row] = stagedRows();
    expect(row).toEqual({ id: staged.id, ownerUserId: null, name: "résumé (1).bin", size: 700, taskId: null, createdAt: expect.any(Number), expiresAt: expect.any(Number) });
    expect(row!.expiresAt - row!.createdAt).toBe(24 * 60 * 60_000);
  });

  test("empty files and duplicate names are fine: the id, never the name, is the file", async () => {
    for (const data of [null, new Uint8Array(0)]) {
      const res = await upload(data, named("same.bin"));
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ name: "same.bin", size: 0 });
    }
    expect(stagedRows()).toHaveLength(2);
    expect(files()).toEqual(stagedRows().map((r) => r.id).sort());
    for (const f of files()) expect(statSync(join(dir, "attachments", f)).size).toBe(0);
  });

  test("a file exactly at the limit is stored; one byte more is refused before anything is written", async () => {
    const ok = await upload(new Uint8Array(1000), named("edge.bin"));
    expect(ok.status).toBe(201);
    expect((await ok.json()).size).toBe(1000);
    const over = await upload(new Uint8Array(1001), named("over.bin"));
    expect(over.status).toBe(413);
    expect(stagedRows()).toHaveLength(1);
    expect(files()).toHaveLength(1);
  });

  test("a chunked body over the limit is cut off at the limit, with no file or row left", async () => {
    // Bun's limit is far above the service's: the service's own count stops the upload, before the whole body arrived.
    server.close();
    server = await serve(deps, 1 << 20);
    const res = await upload(bytesOf(5000, 100), named("chunked.bin"));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("limit") });
    expect(stagedRows()).toEqual([]);
    expect(files()).toEqual([]);
    // Bun's backstop: with its limit one byte over the file limit (what `main.ts` sets once the file limit reaches the
    // JSON body limit), Bun answers 413 itself and ends the body, so the handler learns of it only as it reads: the
    // same answer, and the file goes once the handler is done.
    server.close();
    server = await serve(deps, 1001);
    const byBun = await upload(bytesOf(5000, 100), named("chunked.bin"));
    expect(byBun.status).toBe(413);
    expect(stagedRows()).toEqual([]);
    await waitFor(() => files().length === 0, "the refused upload's file to be removed");
  });

  test("refuses a missing or malformed name, a wrong content type and a bad Content-Length before writing", async () => {
    expect((await upload("x", {})).status).toBe(400);
    expect((await upload("x", { "content-disposition": "attachment; filename=../x" })).status).toBe(400);
    expect((await upload("x", { ...named("a.txt"), "content-type": "text/plain" })).status).toBe(415);
    expect(files()).toEqual([]);
    expect(stagedRows()).toEqual([]);
  });

  test("a body shorter than its Content-Length is refused whole, and a hung-up client leaves nothing behind", async () => {
    // `fetch` will not send a Content-Length that disagrees with the body, so the truncation is checked at the service.
    await expect(
      deps.attachments.stage({ stream: bytesOf(400), name: "cut.bin", ownerUserId: null, contentLength: 1000 }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("incomplete") });
    expect(stagedRows()).toEqual([]);
    expect(files()).toEqual([]);
    // A real loopback upload that the client cuts off mid-body. The body is chunked, so the server has put bytes on
    // disk and is waiting for the rest when the socket closes: it must remove that partial file and store no row.
    const { port } = new URL(server.url());
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: Number(port),
      socket: { data() {}, error() {} },
    });
    socket.write(
      "POST /api/task-attachments HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${port}\r\n` +
        "Content-Type: application/octet-stream\r\n" +
        'Content-Disposition: attachment; filename="cut-off.bin"\r\n' +
        "Transfer-Encoding: chunked\r\n\r\n" +
        "190\r\n" + // 400 bytes, then nothing more.
        "x".repeat(400) +
        "\r\n",
    );
    // The server has written exactly those bytes and no row yet (the file is created empty, then filled as bytes arrive).
    await waitFor(() => files().length === 1 && statSync(join(dir, "attachments", files()[0]!)).size === 400, "the partial file to hold the 400 bytes sent");
    expect(stagedRows()).toEqual([]);
    socket.end();
    await waitFor(() => files().length === 0, "the cut-off upload's file to be removed");
    expect(stagedRows()).toEqual([]);
  });

  test("quota: staged bytes count, in flight included, also for chunked bodies; a refused upload holds nothing", async () => {
    server.close();
    server = await serve(deps, 1 << 20);
    const a = await upload(new Uint8Array(1000), named("a.bin"));
    expect(a.status).toBe(201);
    // 1000 stored + 600 announced > 1500: refused before a byte is written.
    const b = await upload(new Uint8Array(600), named("b.bin"));
    expect(b.status).toBe(507);
    expect(await b.json()).toMatchObject({ error: expect.stringContaining("quota") });
    expect(files()).toHaveLength(1);
    // A chunked body counts as it arrives: 500 bytes fit in what is left of the quota, the 501st byte ends the upload.
    const c = await upload(bytesOf(900, 100), named("c.bin"));
    expect(c.status).toBe(507);
    expect(files()).toHaveLength(1);
    // Two chunked uploads at once cannot both pass: whatever one holds back is what the other may use.
    const first = upload(bytesOf(400, 100), named("d.bin"));
    const second = await upload(bytesOf(400, 100), named("e.bin"));
    expect([201, 507]).toContain((await first).status);
    expect([201, 507]).toContain(second.status);
    expect(stagedRows().reduce((n, r) => n + r.size, 0)).toBeLessThanOrEqual(1500);
    expect(files().length).toBe(stagedRows().length);
  });

  test("the quota counts an upload in flight as its bytes arrive", async () => {
    // The server has read 900 bytes of a chunked upload and is waiting for the rest; no row exists yet.
    const rest = Promise.withResolvers<void>();
    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(900));
        await rest.promise;
        controller.enqueue(new Uint8Array(100));
        controller.close();
      },
    });
    const inflight = upload(slow, named("slow.bin"));
    await waitFor(() => files().length === 1 && statSync(join(dir, "attachments", files()[0]!)).size === 900);
    // 900 in flight + 1000 announced > 1500: refused before a byte of it is written.
    const refused = await upload(new Uint8Array(1000), named("big.bin"));
    expect(refused.status).toBe(507);
    expect(files()).toHaveLength(1);
    rest.resolve();
    expect((await inflight).status).toBe(201);
    expect(stagedRows().reduce((n, r) => n + r.size, 0)).toBe(1000);
  });

  test("at most maxConcurrentUploads uploads of one owner are in flight, whatever their size", async () => {
    // Zero-length uploads reserve no bytes, so the byte quota alone would let any number of them hold a file and a
    // descriptor each. Four (the default) are held open; the fifth is refused before a file is made for it.
    const held = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    const starts = held.map((gate) => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new Uint8Array(10));
          await gate.promise;
          controller.close();
        },
      });
      const res = upload(stream, named("held.bin"));
      return { res, stream };
    });
    await waitFor(() => files().length === 4, "the four held uploads to have their files");
    const fifth = await upload(new Uint8Array(10), named("fifth.bin"));
    expect(fifth.status).toBe(507);
    expect(await fifth.json()).toEqual({ error: "at most 4 uploads at once" });
    expect(files()).toHaveLength(4);
    expect(stagedRows()).toEqual([]);
    // One held upload ends, which frees its slot: the next upload is taken again.
    held[0]!.resolve();
    expect((await starts[0]!.res).status).toBe(201);
    expect((await upload(new Uint8Array(10), named("after.bin"))).status).toBe(201);
    for (const gate of held.slice(1)) gate.resolve();
    await Promise.all(starts.slice(1).map((s) => s.res));
    // The four held uploads and the one after them; the refused fifth never became a row.
    expect(stagedRows()).toHaveLength(5);
  });

  test("an expired staged file frees its quota at once, before the sweep removes it", async () => {
    let now = Date.now();
    deps = testDeps({ config: { dataDir: dir, attachments: { maxFileBytes: 1000, quotaBytes: 1500 } } });
    deps.attachments = new AttachmentService({ db: deps.db, config: deps.config.attachments, dataDir: dir, now: () => now });
    server.close();
    server = await serve(deps);
    const { id: old } = (await (await upload(new Uint8Array(600), named("old.bin"))).json()) as StagedAttachment;
    // The sum is read while the file is valid, so it is what the cache holds.
    expect((await upload(new Uint8Array(900), named("fills.bin"))).status).toBe(201);
    await fetch(server.url(`/api/task-attachments/${stagedRows().find((r) => r.name === "fills.bin")!.id}`), { method: "DELETE" });
    // The old file expires; no sweep runs. Its 600 bytes must not count any more, so 1000 fit in the 1500 quota.
    now += 25 * 60 * 60_000;
    expect((await upload(new Uint8Array(1000), named("new.bin"))).status).toBe(201);
    expect(stagedRows().map((r) => r.name).sort()).toEqual(["new.bin", "old.bin"]);
    expect(existsSync(join(dir, "attachments", old))).toBe(true);
  });

  test("an expired staged file is not found by DELETE any more; the sweep removes it", async () => {
    let now = Date.now();
    deps = testDeps({ config: { dataDir: dir, attachments: { maxFileBytes: 1000, quotaBytes: 1500 } } });
    deps.attachments = new AttachmentService({ db: deps.db, config: deps.config.attachments, dataDir: dir, now: () => now });
    server.close();
    server = await serve(deps);
    const { id } = (await (await upload("abc", named("old.bin"))).json()) as StagedAttachment;
    // Before its expiry the owner can delete it (the DELETE below would 204); after it, the file is the sweep's.
    now += 25 * 60 * 60_000;
    const gone = await fetch(server.url(`/api/task-attachments/${id}`), { method: "DELETE" });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "Attachment not found" });
    // Still there, row and file, until the sweep.
    expect(stagedRows().map((r) => r.id)).toEqual([id]);
    expect(existsSync(join(dir, "attachments", id))).toBe(true);
    await deps.attachments.sweep();
    expect(stagedRows()).toEqual([]);
    expect(files()).toEqual([]);
  });

  test("a sweep at exactly the moment of expiry removes the file that is unusable from that moment on", async () => {
    let now = Date.now();
    deps = testDeps({ config: { dataDir: dir, attachments: { maxFileBytes: 1000, quotaBytes: 1500 } } });
    deps.attachments = new AttachmentService({ db: deps.db, config: deps.config.attachments, dataDir: dir, now: () => now });
    server.close();
    server = await serve(deps);
    const { id } = (await (await upload("abc", named("edge.bin"))).json()) as StagedAttachment;
    const expiresAt = stagedRows()[0]!.expiresAt;
    // At exactly `expiresAt` the file can no longer be claimed or deleted, so the sweep must not leave it behind
    // until the next run either (`lt` instead of `lte` here would). The claim runs where the task route runs it:
    // in a transaction, counted, and rolled back when the count does not match.
    now = expiresAt;
    const found = deps.db.transaction((tx) => deps.attachments.claimForTask(tx, "01ARZ3NDEKTSV4RRFFQ69G5FAV", [id], null));
    // Nothing matched, so the route's count check would throw and roll the task creation back.
    expect(found).toBe(0);
    expect(stagedRows().map((r) => r.taskId)).toEqual([null]);
    expect((await fetch(server.url(`/api/task-attachments/${id}`), { method: "DELETE" })).status).toBe(404);
    await deps.attachments.sweep();
    expect(stagedRows()).toEqual([]);
    expect(files()).toEqual([]);
  });

  test("streams: while the client is still sending, most of what it sent is already on disk (no whole-body buffering)", async () => {
    const total = 48 * 1024 * 1024;
    const srvBig = await serve(testDeps({ config: { dataDir: dir, attachments: { maxFileBytes: 64 * 1024 * 1024, quotaBytes: 128 * 1024 * 1024 } } }));
    const serverFile = () => {
      const [file] = files();
      return file === undefined ? 0 : statSync(join(dir, "attachments", file)).size;
    };
    const t = observedUpload(total, 256 * 1024, serverFile);
    const res = await fetch(srvBig.url("/api/task-attachments"), {
      method: "POST",
      body: t.stream,
      duplex: "half",
      headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="big.bin"` },
    } as RequestInit);
    expect(res.status).toBe(201);
    expect((await res.json()).size).toBe(total);
    // `await req.arrayBuffer()` first would leave 0 bytes on disk when the client is done sending.
    expect(t.onDiskWhenSent()).toBeGreaterThan(total / 2);
    srvBig.close();
  });

  test("DELETE removes only the caller's own staged file", async () => {
    const { id } = (await (await upload("abc", named("mine.bin"))).json()) as StagedAttachment;
    const gone = await fetch(server.url(`/api/task-attachments/${id}`), { method: "DELETE" });
    expect(gone.status).toBe(204);
    expect(stagedRows()).toEqual([]);
    expect(files()).toEqual([]);
    expect((await fetch(server.url(`/api/task-attachments/${id}`), { method: "DELETE" })).status).toBe(404);
    expect((await fetch(server.url(`/api/task-attachments/not-a-ulid`), { method: "DELETE" })).status).toBe(404);
  });

  test("X-Orch-Account: with auth off the only accepted account is `none`, before anything is written", async () => {
    expect((await upload("x", named("a.txt", { "x-orch-account": "1001" }))).status).toBe(403);
    expect((await upload("x", named("a.txt", { "x-orch-account": "none" }))).status).toBe(201);
    const { id } = stagedRows()[0]!;
    expect((await fetch(server.url(`/api/task-attachments/${id}`), { method: "DELETE", headers: { "x-orch-account": "1001" } })).status).toBe(403);
    expect(stagedRows()).toHaveLength(1);
    const body = { title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] };
    expect((await create(body, { "x-orch-account": "1001" })).status).toBe(403);
    expect(deps.db.select().from(tasks).all()).toEqual([]);
    expect(stagedRows()[0]!.taskId).toBeNull();
  });

  test("a foreign Origin is refused even with auth off", async () => {
    const res = await upload("x", named("a.txt", { origin: "https://evil.test" }));
    expect(res.status).toBe(403);
    expect(files()).toEqual([]);
    expect((await fetch(server.url(`/api/task-attachments/01ARZ3NDEKTSV4RRFFQ69G5FAV`), { method: "DELETE", headers: { origin: "https://evil.test" } })).status).toBe(403);
  });

  test("sweep: expired staged files go, claimed files and uploads in flight stay, orphans go", async () => {
    let now = Date.now();
    deps = testDeps({ config: { dataDir: dir, attachments: { maxFileBytes: 1000, quotaBytes: 5000, stagingTtlMs: 1000 } } });
    deps.attachments = new AttachmentService({ db: deps.db, config: deps.config.attachments, dataDir: dir, now: () => now });
    server.close();
    server = await serve(deps);
    // An old server instance left a file without a row, and a row without a file.
    writeFileSync(join(dir, "attachments", "01ARZ3NDEKTSV4RRFFQ69G5FAV"), "orphan");
    const { id: fresh } = (await (await upload("abc", named("fresh.bin"))).json()) as StagedAttachment;
    const { id: old } = (await (await upload("old", named("old.bin"))).json()) as StagedAttachment;
    deps.db.update(taskAttachments).set({ createdAt: now - 5000, expiresAt: now - 4000 }).where(eq(taskAttachments.id, old)).run();
    deps.db.insert(taskAttachments).values({ id: "01ARZ3NDEKTSV4RRFFQ69G5FAW", ownerUserId: null, name: "rowless.bin", size: 3, taskId: null, createdAt: now, expiresAt: now + 1000 }).run();
    await deps.attachments.sweep();
    expect(stagedRows().map((r) => r.id)).toEqual([fresh]);
    expect(files()).toEqual([fresh]);
    // Claimed files never expire.
    const created = await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [fresh] });
    expect(created.status).toBe(201);
    now += 10_000;
    await deps.attachments.sweep();
    expect(existsSync(join(dir, "attachments", fresh))).toBe(true);
    expect(stagedRows()[0]!.taskId).not.toBeNull();
    // A staged file past its expiry is removed, row and file.
    const { id: later } = (await (await upload("x", named("later.bin"))).json()) as StagedAttachment;
    now += 10_000;
    await deps.attachments.sweep();
    expect(existsSync(join(dir, "attachments", later))).toBe(false);
    expect(stagedRows().map((r) => r.id)).toEqual([fresh]);
  });

  test("sweep leaves an upload in flight alone", async () => {
    const rest = Promise.withResolvers<void>();
    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(100));
        await rest.promise;
        controller.enqueue(new Uint8Array(100));
        controller.close();
      },
    });
    const pending = upload(slow, named("slow.bin"));
    // The file exists without a row: exactly what the sweep must not take for an orphan.
    await waitFor(() => files().length === 1 && stagedRows().length === 0);
    await deps.attachments.sweep();
    expect(files()).toHaveLength(1);
    rest.resolve();
    expect((await pending).status).toBe(201);
    expect(stagedRows()).toHaveLength(1);
  });

  test("sweep: a storage error is not a missing file (row and file stay); only a file that is really gone drops the row", async () => {
    const { id } = (await (await upload("keep", named("keep.bin"))).json()) as StagedAttachment;
    const stored = join(dir, "attachments", id);
    // The sweep's `stat` fails for this one file with an I/O error; the file itself is untouched.
    let failing = true;
    const withFailingStat = new AttachmentService({
      db: deps.db,
      config: deps.config.attachments,
      dataDir: dir,
      stat: async (path) => {
        if (failing && path === stored) throw Object.assign(new Error("injected I/O error"), { code: "EIO" });
        return fsStat(path);
      },
    });
    await withFailingStat.sweep();
    expect(stagedRows()).toMatchObject([{ id, taskId: null }]);
    expect(existsSync(stored)).toBe(true);
    // The next sweep sees the file again: nothing to do, the row stays put.
    failing = false;
    await withFailingStat.sweep();
    expect(stagedRows()).toMatchObject([{ id, taskId: null }]);
    // Now the file is really gone: the row follows it.
    rmSync(stored);
    await withFailingStat.sweep();
    expect(stagedRows()).toEqual([]);
    expect(files()).toEqual([]);
  });

  test("a close failure is a failed upload: no row, no file, the reservation released, 507", async () => {
    // Storage can report `ENOSPC` only on close, after every write succeeded (delayed block allocation). The handle
    // writes normally and fails on close, through the seam the sweep's `stat` already has. A `FileHandle`'s methods
    // are on its prototype, so the real one is wrapped explicitly rather than spread.
    // The real handle is still released before the injected failure, as a close that failed would have released its
    // descriptor; keeping it open would trip Node's check for handles collected while open.
    const failingClose = (code: string): typeof open =>
      async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        return {
          write: handle.write.bind(handle),
          close: async () => {
            await handle.close();
            throw Object.assign(new Error(`injected ${code}`), { code });
          },
        } as unknown as typeof handle;
      };
    // The file limit equals the quota, so one upload can hold the whole quota: a leaked reservation would then
    // refuse the next upload of that size.
    const full = { maxFileBytes: 1500, quotaBytes: 1500 };
    const depsFull = testDeps({ config: { dataDir: dir, attachments: full } });
    const failing = new AttachmentService({ db: depsFull.db, config: depsFull.config.attachments, dataDir: dir, openFile: failingClose("ENOSPC") });
    server.close();
    server = await serve({ ...depsFull, attachments: failing });
    // Rows are read from this server's own database (`stagedRows` reads the shared `deps.db`); the files are in
    // the shared `dir` either way.
    const res = await upload(new Uint8Array(1500), named("disk-full.bin"));
    expect(res.status).toBe(507);
    expect(await res.json()).toEqual({ error: "not enough storage space" });
    expect(depsFull.db.select().from(taskAttachments).all()).toEqual([]);
    expect(files()).toEqual([]);
    // The reservation is released: the same size can be attempted again (and fails the same way, for the same reason).
    expect((await upload(new Uint8Array(1500), named("again.bin"))).status).toBe(507);
    expect(depsFull.db.select().from(taskAttachments).all()).toEqual([]);
    expect(files()).toEqual([]);
    // With a handle that closes normally again, the same upload is stored.
    server.close();
    server = await serve(depsFull);
    expect((await upload(new Uint8Array(1500), named("ok.bin"))).status).toBe(201);
    expect(depsFull.db.select().from(taskAttachments).all()).toHaveLength(1);
    expect(files()).toHaveLength(1);
  });

  test("a close failure after the body failed keeps the body's error: the limit's 413, not a 500", async () => {
    // The file is over the limit, so the write loop throws an `AttachmentError`; close then fails as well. The
    // original 413 must be the answer: a `finally` that threw would replace it with the close error's 500.
    const failing = new AttachmentService({
      db: deps.db,
      config: deps.config.attachments,
      dataDir: dir,
      openFile: async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        return {
          write: handle.write.bind(handle),
          close: async () => {
            await handle.close();
            throw Object.assign(new Error("injected close failure"), { code: "EIO" });
          },
        } as unknown as typeof handle;
      },
    });
    server.close();
    server = await serve({ ...deps, attachments: failing });
    const res = await upload(bytesOf(2000, 100), named("over.bin"));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("limit") });
    expect(stagedRows()).toEqual([]);
    expect(files()).toEqual([]);
  });

  test("a task claims its attachments exactly once, atomically, before the manager starts", async () => {
    const ids: string[] = [];
    for (const name of ["a.bin", "b.bin", "c.bin"]) ids.push(((await (await upload(name, named(name))).json()) as StagedAttachment).id);
    const created = await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: ids });
    expect(created.status).toBe(201);
    const task = (await created.json()) as TaskRow;
    expect(deps.attachments.forTask(task.id).map((r) => r.id)).toEqual(ids);
    expect(stagedRows().every((r) => r.taskId === task.id)).toBe(true);
    expect(existsSync(join(dir, "attachments", ids[0]!))).toBe(true);
    // Claimed files are no longer staged: no second claim, no delete.
    const again = await create({ title: "T2", message: "go", settings: settingsFor(), attachmentIds: [ids[0]!] });
    expect(again.status).toBe(400);
    expect((await fetch(server.url(`/api/task-attachments/${ids[0]}`), { method: "DELETE" })).status).toBe(404);
    // The manager run was created after the claim (the task row points at it), nothing else was claimed.
    expect(deps.db.select().from(tasks).all()).toHaveLength(1);
    expect(deps.db.select().from(runs).where(eq(runs.taskId, task.id)).all()).toHaveLength(1);
  });

  test("a failed claim creates no task, no message and no partial claim", async () => {
    const good = ((await (await upload("a", named("a.bin"))).json()) as StagedAttachment).id;
    const created = await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [good, "01ARZ3NDEKTSV4RRFFQ69G5FAV"] });
    expect(created.status).toBe(400);
    expect(await created.json()).toMatchObject({ error: expect.stringContaining("Attachments rejected") });
    expect(deps.db.select().from(tasks).all()).toEqual([]);
    expect(deps.db.select().from(schema.taskMessages).all()).toEqual([]);
    expect(deps.db.select().from(runs).all()).toEqual([]);
    expect(stagedRows()).toMatchObject([{ id: good, taskId: null }]);
    expect(existsSync(join(dir, "attachments", good))).toBe(true);
    // A second task can still take it: nothing was claimed by the failed one.
    expect((await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [good] })).status).toBe(201);
    expect(stagedRows()[0]!.taskId).not.toBeNull();
  });

  test("a claim by another owner fails whole, and that owner cannot delete it either", async () => {
    const depsAuth = testDeps({ config: { dataDir: dir, ...GITHUB_AUTH }, credentials: { configured: false, tokenFor: async () => "x" } });
    upsertUser(depsAuth, ALICE);
    upsertUser(depsAuth, BOB);
    const srvAuth = await serve(depsAuth);
    const asAlice = { Cookie: `${SESSION_COOKIE}=${signSession(SECRET, ALICE)}` };
    const asBob = { Cookie: `${SESSION_COOKIE}=${signSession(SECRET, BOB)}` };
    const aliceFile = await fetch(srvAuth.url("/api/task-attachments"), {
      method: "POST",
      body: "alice",
      headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="a.bin"`, ...asAlice },
    });
    expect(aliceFile.status).toBe(201);
    const { id } = (await aliceFile.json()) as StagedAttachment;
    const bobCreates = await fetch(srvAuth.url("/api/tasks"), {
      method: "POST",
      body: JSON.stringify({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] }),
      headers: { "Content-Type": "application/json", ...asBob },
    });
    expect(bobCreates.status).toBe(400);
    expect(depsAuth.db.select().from(tasks).all()).toEqual([]);
    expect(depsAuth.db.select().from(taskAttachments).where(eq(taskAttachments.id, id)).get()!.taskId).toBeNull();
    // Bob cannot delete it either.
    expect((await fetch(srvAuth.url(`/api/task-attachments/${id}`), { method: "DELETE", headers: asBob })).status).toBe(404);
    expect((await fetch(srvAuth.url(`/api/task-attachments/${id}`), { method: "DELETE", headers: asAlice })).status).toBe(204);
    srvAuth.close();
  });

  test("an expired file is refused through the route with no task, message or run and nothing claimed", async () => {
    const { id } = (await (await upload("old", named("old.bin"))).json()) as StagedAttachment;
    // Still on disk and still a row, but past its expiry: what the sweep would remove has not been swept yet.
    deps.db.update(taskAttachments).set({ expiresAt: Date.now() - 1 }).where(eq(taskAttachments.id, id)).run();
    const created = await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] });
    expect(created.status).toBe(400);
    expect(await created.json()).toMatchObject({ error: expect.stringContaining("Attachments rejected") });
    expect(deps.db.select().from(tasks).all()).toEqual([]);
    expect(deps.db.select().from(schema.taskMessages).all()).toEqual([]);
    expect(deps.db.select().from(runs).all()).toEqual([]);
    expect(stagedRows()).toMatchObject([{ id, taskId: null }]);
    expect(existsSync(join(dir, "attachments", id))).toBe(true);
  });

  test("a deleted file's id is refused like an unknown one, with no task and nothing claimed", async () => {
    const { id } = (await (await upload("gone", named("gone.bin"))).json()) as StagedAttachment;
    expect((await fetch(server.url(`/api/task-attachments/${id}`), { method: "DELETE" })).status).toBe(204);
    const created = await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] });
    expect(created.status).toBe(400);
    expect(await created.json()).toMatchObject({ error: expect.stringContaining("Attachments rejected") });
    expect(deps.db.select().from(tasks).all()).toEqual([]);
    expect(deps.db.select().from(schema.taskMessages).all()).toEqual([]);
    expect(stagedRows()).toEqual([]);
    expect(files()).toEqual([]);
  });

  test("a valid attachment with a creation that fails after the claim rolls back the claim, task and message", async () => {
    const { id } = (await (await upload("ok", named("ok.bin"))).json()) as StagedAttachment;
    // `inTx` runs inside the creation transaction after the claim: a failure there must undo the claim as well. The
    // body is parsed the way the route parses it, so the service gets what a real request gives it.
    const parsed = CreateTaskBody.parse({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] });
    expect(() =>
      deps.tasks.create(
        parsed,
        null,
        {
          inTx: () => {
            throw new Error("creation failed after the claim");
          },
        },
      ),
    ).toThrow("creation failed after the claim");
    expect(deps.db.select().from(tasks).all()).toEqual([]);
    expect(deps.db.select().from(schema.taskMessages).all()).toEqual([]);
    expect(deps.db.select().from(runs).all()).toEqual([]);
    expect(stagedRows()).toMatchObject([{ id, taskId: null }]);
    expect(existsSync(join(dir, "attachments", id))).toBe(true);
    // Nothing of it stuck: the file can still be claimed by a task created afterwards.
    expect((await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] })).status).toBe(201);
    expect(stagedRows()[0]!.taskId).not.toBeNull();
  });

  test("POST /api/tasks refuses a foreign Origin even with auth off; the server's own Origin and none still create", async () => {
    // A browser sends this cross-origin without a preflight, so a page on another site could otherwise create tasks.
    const foreign = await create({ title: "T", message: "go", settings: settingsFor() }, { origin: "https://evil.test", "content-type": "text/plain" });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: "origin not allowed" });
    expect(deps.db.select().from(tasks).all()).toEqual([]);
    // The configured public URL is allowed, and so is a client that sends no Origin (curl, the MCP tool).
    expect(deps.config.publicUrl).toBe("http://127.0.0.1:7800");
    expect((await create({ title: "T", message: "go", settings: settingsFor() }, { origin: deps.config.publicUrl })).status).toBe(201);
    expect((await create({ title: "T2", message: "go", settings: settingsFor() })).status).toBe(201);
    expect(deps.db.select().from(tasks).all()).toHaveLength(2);
  });

  test("account switch: a draft's uploads and its task belong to the session's account, not to the one named before", async () => {
    const depsAuth = testDeps({ config: { dataDir: dir, ...GITHUB_AUTH }, credentials: { configured: false, tokenFor: async () => "x" } });
    upsertUser(depsAuth, ALICE);
    upsertUser(depsAuth, BOB);
    const srvAuth = await serve(depsAuth);
    const cookie = (user: typeof ALICE) => ({ Cookie: `${SESSION_COOKIE}=${signSession(SECRET, user)}` });
    // Alice stages a file and names her account.
    const staged = await fetch(srvAuth.url("/api/task-attachments"), {
      method: "POST",
      body: "x",
      headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="a.bin"`, "x-orch-account": ALICE.id, ...cookie(ALICE) },
    });
    expect(staged.status).toBe(201);
    const { id } = (await staged.json()) as StagedAttachment;
    // Bob's session, still naming Alice's account from the draft: refused, before any write.
    const asBob = await fetch(srvAuth.url("/api/task-attachments"), {
      method: "POST",
      body: "y",
      headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="b.bin"`, "x-orch-account": ALICE.id, ...cookie(BOB) },
    });
    expect(asBob.status).toBe(403);
    expect(depsAuth.db.select().from(taskAttachments).all()).toHaveLength(1);
    const bobTask = await fetch(srvAuth.url("/api/tasks"), {
      method: "POST",
      body: JSON.stringify({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] }),
      headers: { "Content-Type": "application/json", "x-orch-account": ALICE.id, ...cookie(BOB) },
    });
    expect(bobTask.status).toBe(403);
    expect(depsAuth.db.select().from(tasks).all()).toEqual([]);
    // The same request with Bob's own account passes the header check and fails on the foreign file: nothing claimed.
    const bobOwn = await fetch(srvAuth.url("/api/tasks"), {
      method: "POST",
      body: JSON.stringify({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] }),
      headers: { "Content-Type": "application/json", "x-orch-account": BOB.id, ...cookie(BOB) },
    });
    expect(bobOwn.status).toBe(400);
    expect(depsAuth.db.select().from(tasks).all()).toEqual([]);
    // A fresh draft under the account now signed in works end to end: Bob stages his own file (naming his account,
    // and once without the header) and creates a task with it. Alice's file is still hers and still unclaimed.
    const accounts: Record<string, string>[] = [{ "x-orch-account": BOB.id }, {}];
    for (const account of accounts) {
      const bobFile = await fetch(srvAuth.url("/api/task-attachments"), {
        method: "POST",
        body: "bob",
        headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="bob.bin"`, ...account, ...cookie(BOB) },
      });
      expect(bobFile.status).toBe(201);
      const bobId = ((await bobFile.json()) as StagedAttachment).id;
      expect(depsAuth.db.select().from(taskAttachments).where(eq(taskAttachments.id, bobId)).get()!.ownerUserId).toBe(BOB.id);
      const fresh = await fetch(srvAuth.url("/api/tasks"), {
        method: "POST",
        body: JSON.stringify({ title: "Bob's task", message: "go", settings: settingsFor(), attachmentIds: [bobId] }),
        headers: { "Content-Type": "application/json", ...account, ...cookie(BOB) },
      });
      expect(fresh.status).toBe(201);
      const bobRow = depsAuth.db.select().from(taskAttachments).where(eq(taskAttachments.id, bobId)).get()!;
      expect(bobRow.ownerUserId).toBe(BOB.id);
      expect(bobRow.taskId).toBe(((await fresh.json()) as TaskRow).id);
    }
    expect(depsAuth.db.select().from(tasks).all()).toHaveLength(2);
    expect(depsAuth.db.select().from(taskAttachments).where(eq(taskAttachments.id, id)).get()!.taskId).toBeNull();
    // Alice finishes her draft from her own session.
    const aliceTask = await fetch(srvAuth.url("/api/tasks"), {
      method: "POST",
      body: JSON.stringify({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [id] }),
      headers: { "Content-Type": "application/json", "x-orch-account": ALICE.id, ...cookie(ALICE) },
    });
    expect(aliceTask.status).toBe(201);
    expect(depsAuth.db.select().from(taskAttachments).where(eq(taskAttachments.id, id)).get()!.taskId).not.toBeNull();
    srvAuth.close();
  });

  test("requests without files and the old body keep working", async () => {
    expect((await create({ title: "T", message: "go", settings: settingsFor() })).status).toBe(201);
    expect((await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: [] })).status).toBe(201);
    expect(stagedRows()).toEqual([]);
    // Validation: up to 20 unique ULIDs.
    expect(CreateTaskBody.safeParse({ title: "T", message: "go", settings: settingsFor(), attachmentIds: ["nope"] }).success).toBe(false);
    const many = Array.from({ length: 21 }, (_, i) => `01ARZ3NDEKTSV4RRFFQ69G5FA${"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[i]}`);
    expect(CreateTaskBody.safeParse({ title: "T", message: "go", settings: settingsFor(), attachmentIds: many }).success).toBe(false);
    expect(CreateTaskBody.safeParse({ title: "T", message: "go", settings: settingsFor(), attachmentIds: ["01ARZ3NDEKTSV4RRFFQ69G5FAV", "01ARZ3NDEKTSV4RRFFQ69G5FAV"] }).success).toBe(false);
    expect(CreateTaskBody.safeParse({ title: "T", message: "go", settings: settingsFor(), attachmentIds: ["01ARZ3NDEKTSV4RRFFQ69G5FAV"] }).success).toBe(true);
    expect((await create({ title: "T", message: "go", settings: settingsFor(), attachmentIds: ["nope"] })).status).toBe(400);
  });

  test("raising Bun's request limit for uploads does not raise it for JSON routes", async () => {
    // The realistic server: Bun's limit covers a 5 GiB upload, so it is Bun that lets these through, and `readJson` that refuses.
    const depsBig = testDeps({ config: { dataDir: dir } });
    const srvBig = await serve(depsBig);
    // A chunked body past the JSON cap, streamed: the route stops reading at the cap, without holding the body.
    let sent = 0;
    const over = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1024 * 1024;
        if (sent > JSON_BODY_MAX_BYTES + 1024 * 1024) return controller.close();
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
      },
    });
    const res = await fetch(srvBig.url("/api/tasks"), { method: "POST", body: over, duplex: "half", headers: { "Content-Type": "application/json" } } as RequestInit);
    expect(res.status).toBe(413);
    // A body under the cap is parsed: a JSON syntax error is the route's 400, not a size refusal.
    const ok = await fetch(srvBig.url("/api/tasks"), { method: "POST", body: " ".repeat(1024), headers: { "Content-Type": "application/json" } });
    expect(ok.status).toBe(400);
    expect((await ok.json()).error).toBe("Request body must be valid JSON");
    srvBig.close();
  });

  test("a small file limit does not shrink the body limit of every other route", async () => {
    // The server's file limit here is 1000 bytes (`beforeEach`); Bun's request limit must stay at the JSON body limit
    // for the rest of the routes (`main.ts` never sets it below that), so a task body larger than the file limit is
    // accepted. Before the floor, Bun answered 413 with an empty body before the route ran.
    const message = "x".repeat(2000);
    expect(message.length).toBeGreaterThan(deps.config.attachments.maxFileBytes);
    const created = await create({ title: "T", message, settings: settingsFor() });
    expect(created.status).toBe(201);
    expect(((await created.json()) as TaskRow).title).toBe("T");
    expect(deps.db.select().from(schema.taskMessages).all().map((m) => m.text)).toEqual([message]);
    // The file limit itself is unchanged: an upload over it is still refused.
    expect((await upload(new Uint8Array(1001), named("over.bin"))).status).toBe(413);
    expect(stagedRows()).toEqual([]);
  });

  test("a route that never reads a body still refuses a body over the JSON limit; only the upload may take one", async () => {
    // The production server: Bun's limit covers a 5 GiB upload, so it is `refuseOversizedBody` that has to keep the
    // old limit on every other route. `/cancel` never reads its body, so before that middleware a 136 MiB body reached
    // the handler (404 "Run not found") where Bun used to answer 413.
    const depsBig = testDeps({ config: { dataDir: dir } });
    const srvBig = await serve(depsBig);
    const over = JSON_BODY_MAX_BYTES + 8 * 1024 * 1024;
    // `fetch` sends a Content-Length that matches its body, so the declared size goes over a socket of our own.
    const refused = await declareLength(srvBig.url(), "/api/runs/nope/cancel", over);
    expect(refused).toEqual({ status: 413, body: { error: "Request body is too large" } });
    // Nothing ran: there is no such run, and a cancel would not have found one to change either way.
    expect(depsBig.db.select().from(runs).all()).toEqual([]);
    // A body within the limit reaches the handler on a no-body route.
    const within = await declareLength(srvBig.url(), "/api/runs/nope/cancel", 1024);
    expect(within).toEqual({ status: 404, body: { error: "Run not found" } });
    srvBig.close();
    // The upload POST is exempt from that middleware, so a declared size over the JSON limit reaches the service. The
    // size has to stay within Bun's request limit as well, or Bun refuses before any handler: with the file limit
    // one byte over the JSON limit, Bun's is one more, which leaves exactly one length. The request carries no file
    // name, so the service refuses it before reading a byte and no body is sent; its message tells that 400 from the
    // middleware's 413 apart.
    const depsEdge = testDeps({ config: { dataDir: dir, attachments: { maxFileBytes: JSON_BODY_MAX_BYTES + 1 } } });
    const srvEdge = await serve(depsEdge);
    const uploadRes = await declareLength(srvEdge.url(), "/api/task-attachments", JSON_BODY_MAX_BYTES + 1, {
      "content-type": "application/octet-stream",
    });
    expect(uploadRes.status).toBe(400);
    expect(uploadRes.body).toMatchObject({ error: expect.stringContaining("Content-Disposition") });
    expect(readdirSync(join(dir, "attachments"))).toEqual([]);
    srvEdge.close();
  });

  test("a chunked body (no Content-Length) is bounded as it is read, and never read ahead of the route", async () => {
    // Bun's raised request limit (`serve` sets it for uploads, as `main.ts` does) is what lets these bodies through
    // to the server at all; Bun's limit applied to a body only as it was read, so what reads a body bounds it.
    const depsBig = testDeps({ config: { dataDir: dir } });
    const srvBig = await serve(depsBig);
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    const chunked = (total: number) => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= total) return controller.close();
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
    };
    // A JSON route reads the body itself and stops at the limit: the stream ends with its 413, not Bun's 5 GiB.
    const over = await fetch(srvBig.url("/api/tasks"), { method: "POST", body: chunked(JSON_BODY_MAX_BYTES + 1024 * 1024), duplex: "half", headers: { "content-type": "application/json" } } as RequestInit);
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({ error: "Request body is too large" });
    expect(depsBig.db.select().from(tasks).all()).toEqual([]);
    // A `Request` built here carries no `Content-Length` (only `fetch` adds one when it sends), so this is the
    // chunked path through the app, the one a counting guard could read ahead of the route. `/mcp` refuses a
    // request without a token before it reads the body (its own invariant, `mcp.test.ts`; with auth off it would
    // read the body to parse it); the guard must keep that: nothing of the body is read before the route decides.
    const depsAuth = testDeps({ config: { dataDir: dir, ...GITHUB_AUTH }, credentials: { configured: false, tokenFor: async () => "x" } });
    const unread = new Request("http://localhost/mcp", {
      method: "POST",
      // The SDK checks `Accept` before anything else in `/mcp`, so the request must carry what it asks for.
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: "{",
    });
    expect((await createApp(depsAuth).fetch(unread)).status).toBe(401);
    expect(unread.bodyUsed).toBe(false);
    // Within the limit a chunked body still reaches the route that reads it: a JSON syntax error, not a size refusal.
    const ok = await fetch(srvBig.url("/api/tasks"), { method: "POST", body: "{", duplex: "half", headers: { "content-type": "application/json" } } as RequestInit);
    expect(ok.status).toBe(400);
    expect((await ok.json()).error).toBe("Request body must be valid JSON");
    srvBig.close();
  });

  test("Bun's own request limit refuses an upload that declares more than it, before any handler", async () => {
    // Bun's limit one byte over the file limit, as `main.ts` sets it once the file limit reaches the JSON body limit:
    // a declared length two bytes over the file limit is over Bun's as well. Bun answers 413 itself; no handler
    // runs, so no file is made and no row stored.
    server.close();
    server = await serve(deps, deps.config.attachments.maxFileBytes + 1);
    const res = await declareLength(server.url(), "/api/task-attachments", deps.config.attachments.maxFileBytes + 2, {
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="big.bin"',
    });
    expect(res.status).toBe(413);
    expect(files()).toEqual([]);
    expect(stagedRows()).toEqual([]);
  });
});

/**
 * A POST with a `Content-Length` of `bodyBytes` whose body is never sent, over a socket of our own: the server
 * answers from the declared size alone (what a browser's request with that body would look like before it is sent).
 * Resolves with the status and the JSON body of the answer.
 */
function declareLength(
  base: string,
  path: string,
  bodyBytes: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> {
  const { port } = new URL(base);
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: unknown }>();
  // The bytes as they arrive: `Content-Length` counts bytes, and a UTF-8 answer has more of them than characters.
  const received: Uint8Array[] = [];
  let receivedBytes = 0;
  let settled = false;
  const settle = (outcome: { value: { status: number; body: unknown } } | { error: unknown }): void => {
    if (settled) return;
    settled = true;
    if ("error" in outcome) reject(outcome.error);
    else resolve(outcome.value);
  };
  Bun.connect({
    hostname: "127.0.0.1",
    port: Number(port),
    socket: {
      open(sock) {
        const head =
          `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: ${bodyBytes}\r\n` +
          Object.entries(headers)
            .map(([k, v]) => `${k}: ${v}\r\n`)
            .join("") +
          "\r\n";
        sock.write(head);
      },
      data(sock, data) {
        // `data` is a Buffer here, which is a Uint8Array.
        received.push(new Uint8Array(data as Uint8Array));
        receivedBytes += (data as Uint8Array).byteLength;
        const text = Buffer.concat(received).toString("utf8");
        // The answer is JSON and has `Content-Length`; once its body is in, the message is complete (head, the
        // empty line `\r\n\r\n`, then the body). The head is ASCII, so its byte offset is its character offset.
        const split = text.indexOf("\r\n\r\n");
        const head = split === -1 ? "" : text.slice(0, split);
        const length = /content-length:\s*(\d+)/i.exec(head);
        if (split === -1 || length === null || receivedBytes < split + 4 + Number(length[1])) return;
        if (settled) return;
        const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)![1]);
        // The answer is recorded before the socket is torn down: ending it can raise, and the answer is already here.
        try {
          settle({ value: { status, body: JSON.parse(text.slice(split + 4)) } });
        } catch (err) {
          settle({ error: err });
        }
        sock.end();
      },
      close() {
        // A connection that closes before a complete answer (`data` settles those) never delivered one: reported
        // as such, never as an answer with a body that was not read. Bun's own 413 is such an answer: it has a
        // status line and no body, so it is returned as one.
        const text = Buffer.concat(received).toString("utf8");
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(text);
        if (status !== null && text.includes("\r\n\r\n")) {
          settle({ value: { status: Number(status[1]), body: null } });
          return;
        }
        settle({ error: new Error(`no complete answer from ${path}: ${JSON.stringify(text.slice(0, 400))}`) });
      },
      error(_sock, err) {
        settle({ error: err });
      },
    },
  });
  return promise;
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

describe("a 1 GiB upload (opt-in: ORCH_TEST_LARGE_UPLOAD=1)", () => {
  // Skipped, not silently passed: the summary shows the test as skipped when it is not opted into. The directory and
  // the free-space check exist only for a run that opted in (`skipIf` is evaluated as the suite is defined, so a
  // default run creates no directory and never looks at the file system for it); an opted-in run skips when the
  // directory has less room than the source and the stored upload need (2 GiB, with room to spare).
  const room = (() => {
    if (process.env.ORCH_TEST_LARGE_UPLOAD !== "1") return false;
    mkdirSync(largeDir, { recursive: true });
    const st = statfsSync(largeDir);
    return st.bavail * st.bsize >= 3 * GIB;
  })();
  test.skipIf(!room)(
    "streams 1 GiB from disk-backed chunks to disk with the right digest, no 1 GiB allocation",
    async () => {
    const dir = mkdtempSync(join(largeDir, "run-"));
    const restoreProxy = loopbackOffProxy();
    try {
      const deps = testDeps({ config: { dataDir: dir } });
      const server = await serve(deps);
      const total = GIB;
      // The source is a file on disk, uploaded as a stream: nothing of its size is generated or held in memory.
      const fixture = join(dir, "gigabyte-source.bin");
      const expected = await writeFixture(fixture, total);
      const res = await fetch(server.url("/api/task-attachments"), {
        method: "POST",
        body: Bun.file(fixture).stream(),
        duplex: "half",
        headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="gigabyte.bin"` },
      } as RequestInit);
      expect(res.status).toBe(201);
      const staged: StagedAttachment = await res.json();
      expect(staged.size).toBe(total);
      const hash = createHash("sha256");
      const fd = Bun.file(join(dir, "attachments", staged.id));
      const stream = fd.stream();
      const reader = stream.getReader();
      let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
        n += value.byteLength;
      }
      expect(n).toBe(total);
      expect(hash.digest("hex")).toBe(expected);
      server.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      restoreProxy();
    }
  }, 120_000);
});
