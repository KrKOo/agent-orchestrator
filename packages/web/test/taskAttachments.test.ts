import { describe, expect, test } from "bun:test";
import {
  accountOf,
  attachmentIds,
  attachmentsSettled,
  ATTACHMENTS_MAX,
  contentDisposition,
  createDefinitelyRefused,
  createUploadQueue,
  formatBytes,
  rfc5987,
  UploadAbortedError,
  type AttachmentTransport,
  type UploadQueueEvents,
  xhrTransport,
} from "../src/taskAttachments";
import { LOGIN_PATH } from "../src/api";

const file = (name: string, size = 3): File => new File([new Uint8Array(size)], name);

/** One upload the fake transport has started; the test answers it like the server would. */
interface FakeUploadCall {
  file: File;
  account: string;
  onProgress(fraction: number): void;
  signal: AbortSignal;
  /** The server's `201`. */
  resolve(result: { id: string }): void;
  /** The server's error, or the network's. */
  reject(err: unknown): void;
}

/**
 * A transport whose uploads wait for the test. By default an abort rejects the upload, as the browser's XHR does when
 * `abort()` wins the race; with `ignoreAbort` the upload answers after an abort, as one whose answer was already
 * queued when the abort came.
 */
function fakeTransport({ ignoreAbort = false } = {}) {
  const calls: FakeUploadCall[] = [];
  const discards: { id: string; account: string }[] = [];
  const transport: AttachmentTransport = {
    upload(input) {
      const { promise, resolve, reject } = Promise.withResolvers<{ id: string }>();
      calls.push({ ...input, resolve, reject });
      if (!ignoreAbort) input.signal.addEventListener("abort", () => reject(new UploadAbortedError()), { once: true });
      return promise;
    },
    discard(id, account) {
      discards.push({ id, account });
      return Promise.resolve();
    },
  };
  return { transport, calls, discards };
}

const quiet: UploadQueueEvents = { changed() {}, discarded() {} };

/** Lets the microtasks of a queue step run: the start of an upload and its settlement are promise callbacks only. */
const tick = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

describe("wire format", () => {
  test("contentDisposition is RFC 5987 over the UTF-8 name", () => {
    expect(contentDisposition("a b.txt")).toBe("attachment; filename*=UTF-8''a%20b.txt");
    expect(contentDisposition("héllo wörld.png")).toBe("attachment; filename*=UTF-8''h%C3%A9llo%20w%C3%B6rld.png");
    // Quotes, backslashes, CRLF and the separators must be escaped: a raw one would break the header.
    expect(contentDisposition('we"ird\\path/name\r\nX-Evil: yes')).toBe(
      "attachment; filename*=UTF-8''we%22ird%5Cpath%2Fname%0D%0AX-Evil%3A%20yes",
    );
    expect(rfc5987("safe!#$&+-.^_`|~chars")).toBe("safe!#$&+-.^_`|~chars");
    // The characters RFC 5987 leaves out of attr-char, including the three that would end or alter the header value.
    expect(rfc5987("it's (1)*100%.txt")).toBe("it%27s%20%281%29%2A100%25.txt");
  });

  test("accountOf binds a draft to the account of /api/me, with the literal none when auth is disabled", () => {
    expect(accountOf({ authMode: "github", user: { id: "1001", login: "octocat" } })).toBe("1001");
    expect(accountOf({ authMode: "password", user: { id: "7", login: "me" } })).toBe("7");
    expect(accountOf({ authMode: "none", user: null })).toBe("none");
    expect(accountOf(undefined)).toBeNull();
  });

  test("accountOf reports no account for a signed-out session in an auth-enabled mode, never the none account", () => {
    // The server answers 401 before this state shows, but the function must not bind such a draft to `none` on its own.
    expect(accountOf({ authMode: "github", user: null })).toBeNull();
    expect(accountOf({ authMode: "password", user: null })).toBeNull();
  });

  test("formatBytes is readable at each unit", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(3.2 * 1024 ** 2)).toBe("3.2 MiB");
    expect(formatBytes(1024 ** 3)).toBe("1.0 GiB");
    expect(formatBytes(5 * 1024 ** 4)).toBe("5.0 TiB");
  });
});

describe("upload queue", () => {
  test("uploads one file at a time in selection order and keeps the ids in that order", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, { changed() {}, discarded() {} });
    queue.add([file("b.png"), file("a.pdf"), file("c.bin")]);
    queue.setAccount("u1");
    await tick();
    expect(calls.map((c) => c.file.name)).toEqual(["b.png"]);
    calls[0]!.onProgress(0.5);
    calls[0]!.resolve({ id: "id-b" });
    await tick();
    expect(calls.map((c) => c.file.name)).toEqual(["b.png", "a.pdf"]);
    calls[1]!.resolve({ id: "id-a" });
    await tick();
    calls[2]!.resolve({ id: "id-c" });
    await tick();
    const items = queue.list();
    expect(items.map((i) => [i.status, i.progress, i.id])).toEqual([
      ["done", 1, "id-b"],
      ["done", 1, "id-a"],
      ["done", 1, "id-c"],
    ]);
    expect(attachmentIds(items)).toEqual(["id-b", "id-a", "id-c"]);
    expect(attachmentsSettled(items)).toBe(true);
  });

  test("a retry during an active upload is a no-op: the running attempt finishes untouched", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    queue.setAccount("u1");
    queue.add([file("x.txt")]);
    await tick();
    calls[0]!.onProgress(0.4);
    queue.retry("0");
    await tick();
    expect(calls.length).toBe(1);
    expect(queue.list()[0]).toMatchObject({ status: "uploading", progress: 0.4, attempt: 1 });
    calls[0]!.resolve({ id: "first" });
    await tick();
    expect(queue.list()[0]).toMatchObject({ status: "done", id: "first", attempt: 1 });
  });

  test("an error is shown and blocks submission until a retry succeeds", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    queue.setAccount("u1");
    queue.add([file("x.txt")]);
    await tick();
    calls[0]!.reject(new Error("413 too large"));
    await tick();
    expect(queue.list()[0]).toMatchObject({ status: "error", error: "413 too large", progress: null, id: null });
    expect(attachmentsSettled(queue.list())).toBe(false);
    expect(attachmentIds(queue.list())).toEqual([]);
    queue.retry("0");
    await tick();
    expect(calls.length).toBe(2);
    // The stale progress of the failed attempt cannot move the retry's progress.
    calls[0]!.onProgress(0.9);
    expect(queue.list()[0]).toMatchObject({ status: "uploading", progress: null, attempt: 2 });
    calls[1]!.onProgress(0.2);
    expect(queue.list()[0]).toMatchObject({ status: "uploading", progress: 0.2 });
    calls[1]!.resolve({ id: "id2" });
    await tick();
    expect(queue.list()[0]).toMatchObject({ status: "done", id: "id2", attempt: 2 });
  });

  test("picking more files while an upload runs keeps one upload in flight", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    queue.add([file("b")]);
    await tick();
    queue.add([file("c")]);
    await tick();
    // Three picks, one request: b and c wait for a.
    expect(calls.map((c) => c.file.name)).toEqual(["a"]);
    expect(queue.list().map((i) => i.status)).toEqual(["uploading", "queued", "queued"]);
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    expect(calls.map((c) => c.file.name)).toEqual(["a", "b"]);
    calls[1]!.resolve({ id: "id-b" });
    await tick();
    calls[2]!.resolve({ id: "id-c" });
    await tick();
    expect(attachmentIds(queue.list())).toEqual(["id-a", "id-b", "id-c"]);
  });

  test("a late 201 for a removed file is discarded under the account it was uploaded with", async () => {
    // A transport that ignores the abort, as a server that already answered 201 does: the response wins the race.
    const calls: { resolve(result: { id: string }): void }[] = [];
    const discards: { id: string; account: string }[] = [];
    const transport: AttachmentTransport = {
      upload() {
        const { promise, resolve } = Promise.withResolvers<{ id: string }>();
        calls.push({ resolve });
        return promise;
      },
      discard: () => Promise.resolve(),
    };
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    queue.remove("0");
    expect(discards).toEqual([]);
    // The abort raced the answer: the server staged the file after all, so the id must not leak.
    calls[0]!.resolve({ id: "late" });
    await tick();
    expect(discards).toEqual([{ id: "late", account: "u1" }]);
    expect(queue.list()).toEqual([]);
  });

  test("a transport that throws synchronously fails the attempt with a Retry, not a stuck row", async () => {
    const transport: AttachmentTransport = {
      upload() {
        throw new Error("header value invalid");
      },
      discard: () => Promise.resolve(),
    };
    const queue = createUploadQueue(transport, quiet);
    queue.setAccount("u1");
    // The throw does not escape into the file-picker handler.
    expect(() => queue.add([file("a"), file("b")])).not.toThrow();
    await tick();
    expect(queue.list()[0]).toMatchObject({ status: "error", error: "header value invalid", attempt: 1 });
    expect(attachmentsSettled(queue.list())).toBe(false);
    // The next file is attempted, and a retry of the first runs a new attempt.
    expect(queue.list()[1]).toMatchObject({ status: "error", error: "header value invalid" });
    queue.retry("0");
    await tick();
    expect(queue.list()[0]).toMatchObject({ status: "error", attempt: 2 });
  });

  test("claim freezes the draft; dispose while claimed discards nothing; unclaim restores the controls", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    expect(queue.claimed).toBe(false);
    queue.claim();
    expect(queue.claimed).toBe(true);
    // No add, remove or retry while the create is in flight; the still-uploading file is aborted by neither.
    expect(queue.add([file("c")])).toBe(0);
    queue.remove("0");
    expect(discards).toEqual([]);
    expect(queue.list().map((i) => i.status)).toEqual(["done", "uploading"]);
    // The form unmounts mid-create: the ids may be the task's already, so nothing is discarded.
    queue.dispose();
    expect(discards).toEqual([]);
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(queue.disposed).toBe(true);
  });

  test("unclaim after a failed create lets the user remove and retry again", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    queue.claim();
    queue.unclaim();
    expect(queue.claimed).toBe(false);
    expect(queue.add([file("b")])).toBe(1);
    await tick();
    queue.remove("0");
    expect(discards).toEqual([{ id: "id-a", account: "u1" }]);
    expect(queue.list().map((i) => i.file.name)).toEqual(["b"]);
  });

  test("a zero-byte file is uploaded as is, and its size shows as 0 B", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    queue.setAccount("none");
    queue.add([file("empty.bin", 0)]);
    await tick();
    expect(calls).toHaveLength(1);
    expect((calls[0]!.file as File).size).toBe(0);
    calls[0]!.resolve({ id: "id-empty" });
    await tick();
    expect(attachmentIds(queue.list())).toEqual(["id-empty"]);
    expect(formatBytes(queue.list()[0]!.file.size)).toBe("0 B");
  });

  test("remove aborts an upload, discards a staged id and lets the next file start", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    expect(calls.map((c) => c.file.name)).toEqual(["a"]);
    const firstSignal = calls[0]!.signal;
    queue.remove("0");
    expect(firstSignal.aborted).toBe(true);
    await tick();
    expect(calls.map((c) => c.file.name)).toEqual(["a", "b"]);
    calls[1]!.resolve({ id: "id-b" });
    await tick();
    queue.remove("1");
    expect(discards).toEqual([{ id: "id-b", account: "u1" }]);
    expect(queue.list()).toEqual([]);
    // The aborted attempt's late rejection does not resurrect the removed row.
    await tick();
    expect(queue.list()).toEqual([]);
  });

  test("the limit is 20 files, on a first pick and on later ones", () => {
    const { transport } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    const files = Array.from({ length: ATTACHMENTS_MAX + 2 }, (_, i) => file(`f${i}`));
    expect(queue.add(files)).toBe(ATTACHMENTS_MAX);
    expect(queue.list()).toHaveLength(ATTACHMENTS_MAX);
    // Full: a later pick adds nothing.
    expect(queue.add([file("late")])).toBe(0);
    expect(queue.list()).toHaveLength(ATTACHMENTS_MAX);
    // A pick that fits partly is cut at the limit.
    queue.remove("0");
    queue.remove("1");
    expect(queue.add([file("a"), file("b"), file("c")])).toBe(2);
    expect(queue.list()).toHaveLength(ATTACHMENTS_MAX);
    // Removing makes room again, which is then filled by the next pick.
    queue.remove("2");
    expect(queue.add([file("d")])).toBe(1);
    expect(queue.list()).toHaveLength(ATTACHMENTS_MAX);
  });

  test("subscribe reports the list now and on every change until unsubscribed", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    const seen: number[] = [];
    const unsubscribe = queue.subscribe(() => seen.push(queue.list().length));
    expect(seen).toEqual([0]);
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    expect(seen).toContain(1);
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    // The settlement is reported too: the queue changes on its own there.
    expect(queue.list()[0]).toMatchObject({ status: "done" });
    const count = seen.length;
    unsubscribe();
    queue.add([file("b")]);
    await tick();
    expect(seen.length).toBe(count);
  });

  test("the form's create lifecycle on a queue the form holds: the outcome reaches a queue whose component unmounted", async () => {
    // This is the sequence NewTask runs, with the queue as the form holds it: claim when the request leaves, then
    // release or unclaim when the answer comes, even if the attachments component unmounted meanwhile.
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    calls[1]!.resolve({ id: "id-b" });
    await tick();
    const ids = attachmentIds(queue.list());
    expect(ids).toEqual(["id-a", "id-b"]);
    // The request leaves with the ids as they were; the draft freezes.
    queue.claim();
    expect(queue.add([file("c")])).toBe(0);
    // The form unmounts before the answer (the user clicked away): the queue is disposed while claimed.
    queue.dispose();
    expect(discards).toEqual([]);
    // The server refuses the create: the ids are not the task's and are discarded under the account they belong to.
    queue.unclaim();
    expect(queue.claimed).toBe(false);
    expect(discards).toEqual([
      { id: "id-a", account: "u1" },
      { id: "id-b", account: "u1" },
    ]);
  });

  test("the form's create lifecycle when the task is created after the form unmounted: the ids are the task's", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    queue.claim();
    queue.dispose();
    queue.release();
    expect(queue.disposed).toBe(true);
    expect(queue.claimed).toBe(false);
    expect(discards).toEqual([]);
  });

  test("nothing uploads before the account is known, then every queued file does", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    queue.add([file("a")]);
    await tick();
    expect(calls).toHaveLength(0);
    expect(queue.list()[0]).toMatchObject({ status: "queued" });
    queue.setAccount("u1");
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.account).toBe("u1");
  });

  test("switching the account drops the old account's files, aborts its uploads and discards its staged ids", async () => {
    const { transport, calls, discards } = fakeTransport({ ignoreAbort: true });
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    expect(queue.list()[1]).toMatchObject({ status: "uploading" });
    queue.setAccount("u2");
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(discards).toEqual([{ id: "id-a", account: "u1" }]);
    expect(queue.list()).toEqual([]);
    // The new account starts a fresh draft: its files upload under its own id.
    queue.add([file("c")]);
    await tick();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.account).toBe("u2");
    calls[2]!.resolve({ id: "id-c" });
    await tick();
    expect(attachmentIds(queue.list())).toEqual(["id-c"]);
    // The old account's late answer, after its abort, is discarded under the old account, and changes nothing here.
    calls[1]!.resolve({ id: "late-b" });
    await tick();
    expect(discards).toEqual([
      { id: "id-a", account: "u1" },
      { id: "late-b", account: "u1" },
    ]);
    expect(attachmentIds(queue.list())).toEqual(["id-c"]);
  });

  test("an account change while a create is in flight waits for the create's outcome", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    queue.claim();
    queue.setAccount("u2");
    // Nothing is aborted, discarded or cleared while the create may be claiming the ids.
    expect(queue.claimed).toBe(true);
    expect(discards).toEqual([]);
    expect(attachmentIds(queue.list())).toEqual(["id-a"]);
    // The server refused the create: the draft is the old account's again, so the switch applies now.
    queue.unclaim();
    expect(queue.claimed).toBe(false);
    expect(discards).toEqual([{ id: "id-a", account: "u1" }]);
    expect(queue.list()).toEqual([]);
    queue.add([file("c")]);
    await tick();
    expect(calls[1]!.account).toBe("u2");
  });

  test("an account change deferred by a create is dropped when the task is created", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    queue.claim();
    queue.setAccount("u2");
    queue.release();
    expect(queue.disposed).toBe(true);
    expect(queue.claimed).toBe(false);
    expect(discards).toEqual([]);
  });

  test("an empty draft can be bound to any account: switching with no files uploads and discards nothing", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.setAccount("u2");
    queue.setAccount("u3");
    expect(queue.list()).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(discards).toEqual([]);
    // The draft is bound to the last account given, so a file picked afterwards is uploaded under it.
    queue.add([file("a")]);
    await tick();
    expect(calls[0]!.account).toBe("u3");
  });

  test("a draft with a file can be re-bound to another account", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    queue.setAccount("u1");
    queue.setAccount("u2");
    queue.add([file("a")]);
    await tick();
    expect(calls[0]!.account).toBe("u2");
    // The same account again is a no-op.
    queue.setAccount("u2");
    expect(queue.list()).toHaveLength(1);
  });

  test("back to the draft's own account during a create voids the stored switch", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    queue.claim();
    // The session moves away and back before the create settles: the draft stays the u1 draft.
    queue.setAccount("u2");
    queue.setAccount("u1");
    // The server refuses the create: the draft is usable again under the session's account.
    queue.unclaim();
    expect(queue.list()).toHaveLength(1);
    expect(discards).toEqual([]);
    queue.add([file("b")]);
    await tick();
    expect(calls[1]!.account).toBe("u1");
    calls[1]!.resolve({ id: "id-b" });
    await tick();
    expect(attachmentIds(queue.list())).toEqual(["id-a", "id-b"]);
  });

  test("release keeps the claimed ids and discards an id that arrived after the claim", async () => {
    // The create sends only A's id; B's upload was in flight then and answers before the task is created.
    const { transport, calls, discards } = fakeTransport({ ignoreAbort: true });
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    expect(queue.claim()).toEqual(["id-a"]);
    calls[1]!.resolve({ id: "id-b" });
    await tick();
    queue.release();
    // A is the task's; B was in no create and is not left staged on the server.
    expect(discards).toEqual([{ id: "id-b", account: "u1" }]);
    expect(queue.list()).toEqual([]);
  });

  test("release after an unmount during the create discards the id that arrived after the claim", async () => {
    const { transport, calls, discards } = fakeTransport({ ignoreAbort: true });
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    expect(queue.claim()).toEqual(["id-a"]);
    // The form unmounts mid-create; the abort does not stop B, whose answer lands before the create succeeds.
    queue.dispose();
    calls[1]!.resolve({ id: "id-b" });
    await tick();
    expect(discards).toEqual([]);
    queue.release();
    expect(discards).toEqual([{ id: "id-b", account: "u1" }]);
    expect(queue.disposed).toBe(true);
    expect(queue.claimed).toBe(false);
  });

  test("release with only the claimed ids discards nothing", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    expect(queue.claim()).toEqual(["id-a"]);
    queue.release();
    expect(discards).toEqual([]);
  });

  test("dispose aborts uploads, discards staged ids and ignores later callbacks", async () => {
    const { transport, calls, discards } = fakeTransport({ ignoreAbort: true });
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    expect(queue.list()[1]).toMatchObject({ status: "uploading" });
    queue.dispose();
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(discards).toEqual([{ id: "id-a", account: "u1" }]);
    expect(queue.list()).toEqual([]);
    // A 201 that lands after the abort is discarded too: the server staged it for nobody.
    calls[1]!.resolve({ id: "late-b" });
    await tick();
    expect(discards).toEqual([
      { id: "id-a", account: "u1" },
      { id: "late-b", account: "u1" },
    ]);
    expect(queue.list()).toEqual([]);
    // Disposing twice is harmless and discards nothing twice.
    queue.dispose();
    expect(discards).toHaveLength(2);
  });

  test("release keeps the ids the created task claims: nothing is discarded, what still uploads is aborted", async () => {
    const { transport, calls, discards } = fakeTransport({ ignoreAbort: true });
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a"), file("b")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    // The task is created with ["id-a"] while "b" still uploads: a create cannot be submitted then, but release is
    // safe. B's abort wins the race here (the fake answers nothing), so only A is ever staged.
    expect(queue.claim()).toEqual(["id-a"]);
    queue.release();
    expect(discards).toEqual([]);
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(queue.disposed).toBe(true);
    expect(queue.list()).toEqual([]);
    // Afterwards nothing is staged, nothing more is sent, and dispose adds nothing.
    queue.dispose();
    expect(discards).toEqual([]);
    // The aborted upload's late 201 was never part of the task: it is discarded, and nothing reappears.
    calls[1]!.resolve({ id: "late-b" });
    await tick();
    expect(discards).toEqual([{ id: "late-b", account: "u1" }]);
    expect(queue.list()).toEqual([]);
  });

  test("a queue disposed while claimed settles on a later unclaim: the ids are discarded, not left staged", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    queue.claim();
    // The form unmounts mid-create: nothing is discarded yet.
    queue.dispose();
    expect(discards).toEqual([]);
    expect(queue.disposed).toBe(true);
    // The server then refuses the create: the ids are certainly not the task's, so they are discarded now.
    queue.unclaim();
    expect(queue.claimed).toBe(false);
    expect(discards).toEqual([{ id: "id-a", account: "u1" }]);
    queue.unclaim();
    expect(discards).toHaveLength(1);
  });

  test("a queue disposed while claimed settles on a later release: the ids are the task's and stay", async () => {
    const { transport, calls, discards } = fakeTransport();
    const queue = createUploadQueue(transport, {
      changed() {},
      discarded: (id, owner) => discards.push({ id, account: owner }),
    });
    queue.setAccount("u1");
    queue.add([file("a")]);
    await tick();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    queue.claim();
    queue.dispose();
    queue.release();
    expect(queue.disposed).toBe(true);
    expect(queue.claimed).toBe(false);
    expect(discards).toEqual([]);
    queue.unclaim();
    expect(discards).toEqual([]);
  });

  test("createDefinitelyRefused is true only for a 4xx answer from the server", () => {
    // A network error, a timeout or an unknown error carries no status: the request may have landed.
    expect(createDefinitelyRefused(null)).toBe(false);
    expect(createDefinitelyRefused(0)).toBe(false);
    expect(createDefinitelyRefused(500)).toBe(false);
    expect(createDefinitelyRefused(503)).toBe(false);
    // A redirect or a 3xx answer is not a refusal the form can read as "not created" either.
    expect(createDefinitelyRefused(302)).toBe(false);
    expect(createDefinitelyRefused(399)).toBe(false);
    // A refusal answers with 4xx: the server did not create the task.
    expect(createDefinitelyRefused(400)).toBe(true);
    expect(createDefinitelyRefused(401)).toBe(true);
    expect(createDefinitelyRefused(409)).toBe(true);
    expect(createDefinitelyRefused(422)).toBe(true);
    // A timeout or a rate limit can be answered by an intermediary after it forwarded the request, so the task may
    // exist although the client saw a 4xx.
    expect(createDefinitelyRefused(408)).toBe(false);
    expect(createDefinitelyRefused(429)).toBe(false);
  });

  test("claim returns the staged ids of that moment in selection order, and nothing once claimed", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, quiet);
    queue.setAccount("u1");
    queue.add([file("a"), file("b"), file("c")]);
    await tick();
    expect(queue.claim()).toEqual([]);
    queue.unclaim();
    calls[0]!.resolve({ id: "id-a" });
    await tick();
    calls[1]!.resolve({ id: "id-b" });
    await tick();
    expect(queue.claim()).toEqual(["id-a", "id-b"]);
    // Claimed: no second create sends ids.
    expect(queue.claim()).toEqual([]);
  });

  test("a duplicate file name is two rows with their own ids", async () => {
    const { transport, calls } = fakeTransport();
    const queue = createUploadQueue(transport, { changed() {}, discarded() {} });
    queue.add([file("same.txt"), file("same.txt", 9)]);
    queue.setAccount("u1");
    await tick();
    calls[0]!.resolve({ id: "one" });
    await tick();
    calls[1]!.resolve({ id: "two" });
    await tick();
    expect(queue.list().map((i) => [i.file.name, i.file.size, i.id])).toEqual([
      ["same.txt", 3, "one"],
      ["same.txt", 9, "two"],
    ]);
  });
});

describe("xhr transport", () => {
  /** What the stand-in records of one request; the test answers it like a server would. */
  interface FakeXhrRequest {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: unknown;
    withCredentials: boolean;
    aborted: boolean;
    /** How often `send` ran: a request that was never sent never reaches the server. */
    sent: number;
    upload: { onprogress: ((ev: ProgressEvent) => void) | null };
    onabort: (() => void) | null;
    onerror: (() => void) | null;
    onload: (() => void) | null;
    status: number;
    statusText: string;
    responseText: string;
  }

  /** A minimal XMLHttpRequest stand-in: records the request and lets the test answer it. */
  function fakeXhr() {
    const requests: FakeXhrRequest[] = [];
    class FakeXMLHttpRequest implements FakeXhrRequest {
      method = "";
      url = "";
      headers: Record<string, string> = {};
      body: unknown = null;
      withCredentials = false;
      aborted = false;
      sent = 0;
      upload = { onprogress: null };
      onabort: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onload: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      status = 0;
      statusText = "";
      responseText = "";
      constructor() {
        requests.push(this);
      }
      open(method: string, url: string) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
      }
      send(body: unknown) {
        this.sent += 1;
        this.body = body;
      }
      abort() {
        this.aborted = true;
        this.onabort?.();
      }
    }
    return { requests, FakeXMLHttpRequest };
  }

  const withXhr = async <T>(run: (requests: FakeXhrRequest[]) => Promise<T> | T): Promise<T> => {
    const { requests, FakeXMLHttpRequest } = fakeXhr();
    const original = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = FakeXMLHttpRequest as unknown as typeof XMLHttpRequest;
    try {
      return await run(requests);
    } finally {
      globalThis.XMLHttpRequest = original;
    }
  };

  test("POSTs the raw File as octet-stream with RFC 5987 name and account header, and takes the id from 201", () =>
    withXhr(async (requests) => {
      const progress: number[] = [];
      const out = xhrTransport.upload({
        file: file("ré port.png", 5),
        account: "1001",
        onProgress: (f) => progress.push(f),
        signal: new AbortController().signal,
      });
      const req = requests[0]!;
      expect(req.method).toBe("POST");
      expect(req.url).toBe("/api/task-attachments");
      expect(req.headers["Content-Type"]).toBe("application/octet-stream");
      expect(req.headers["Content-Disposition"]).toBe("attachment; filename*=UTF-8''r%C3%A9%20port.png");
      expect(req.headers["X-Orch-Account"]).toBe("1001");
      // The File itself: no read, no base64, no JSON.
      expect(req.body).toBeInstanceOf(File);
      expect((req.body as File).size).toBe(5);
      req.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 } as ProgressEvent);
      req.status = 201;
      req.responseText = JSON.stringify({ id: "att_1", name: "ré port.png", size: 5 });
      req.onload?.();
      expect(await out).toEqual({ id: "att_1" });
      expect(progress).toEqual([0.5]);
    }));

  test("a non-201 answer rejects with the server's error, and a bad JSON body too", () =>
    withXhr(async (requests) => {
      const out = xhrTransport.upload({ file: file("a"), account: "u", onProgress() {}, signal: new AbortController().signal });
      const req = requests[0]!;
      req.status = 413;
      req.statusText = "Payload Too Large";
      req.responseText = JSON.stringify({ error: "File exceeds the limit" });
      req.onload?.();
      await expect(out).rejects.toThrow("File exceeds the limit");
      const out2 = xhrTransport.upload({ file: file("b"), account: "u", onProgress() {}, signal: new AbortController().signal });
      requests[1]!.status = 500;
      requests[1]!.statusText = "";
      requests[1]!.responseText = "<html>oops</html>";
      requests[1]!.onload?.();
      await expect(out2).rejects.toThrow("Upload failed (500 error)");
      const out3 = xhrTransport.upload({ file: file("c"), account: "u", onProgress() {}, signal: new AbortController().signal });
      requests[2]!.status = 201;
      requests[2]!.responseText = "not json";
      requests[2]!.onload?.();
      await expect(out3).rejects.toThrow("not JSON");
      const out4 = xhrTransport.upload({ file: file("d"), account: "u", onProgress() {}, signal: new AbortController().signal });
      requests[3]!.status = 201;
      requests[3]!.responseText = "{}";
      requests[3]!.onload?.();
      await expect(out4).rejects.toThrow("no attachment id");
    }));

  test("abort rejects as cancelled and aborts the request; a settled request is not aborted again", () =>
    withXhr(async (requests) => {
      const abort = new AbortController();
      const out = xhrTransport.upload({ file: file("a"), account: "u", onProgress() {}, signal: abort.signal });
      abort.abort();
      expect(requests[0]!.aborted).toBe(true);
      await expect(out).rejects.toBeInstanceOf(UploadAbortedError);
      // Already settled: the abort listener was removed, nothing fires twice.
      const out2 = xhrTransport.upload({ file: file("b"), account: "u", onProgress() {}, signal: new AbortController().signal });
      requests[1]!.status = 201;
      requests[1]!.responseText = '{"id":"ok"}';
      requests[1]!.onload?.();
      expect(await out2).toEqual({ id: "ok" });
      requests[1]!.onabort?.();
      expect(requests[1]!.aborted).toBe(false);
    }));

  test("an aborted signal rejects without sending", () =>
    withXhr(async (requests) => {
      const abort = new AbortController();
      abort.abort();
      const out = xhrTransport.upload({ file: file("a"), account: "u", onProgress() {}, signal: abort.signal });
      await expect(out).rejects.toBeInstanceOf(UploadAbortedError);
      expect(requests[0]!.body).toBeNull();
      expect(requests[0]!.aborted).toBe(true);
    }));

  test("discard sends the DELETE once and settles on its answer, with the account header", () =>
    withXhr(async (requests) => {
      const out = xhrTransport.discard("att 1", "u1");
      const req = requests[0]!;
      expect(req.method).toBe("DELETE");
      expect(req.url).toBe("/api/task-attachments/att%201");
      expect(req.headers["X-Orch-Account"]).toBe("u1");
      // The request is actually sent, and settles on the answer with nobody firing events by hand.
      expect(req.sent).toBe(1);
      req.onload?.();
      await expect(out).resolves.toBeUndefined();
      const out2 = xhrTransport.discard("att2", "u1");
      expect(requests[1]!.sent).toBe(1);
      requests[1]!.onerror?.();
      await expect(out2).resolves.toBeUndefined();
    }));

  /** `redirectToLogin` navigates `window.location`; this records where it would go. */
  async function withWindow(run: (assigns: string[]) => Promise<void> | void): Promise<void> {
    const assigns: string[] = [];
    const target = globalThis as Record<string, unknown>;
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      value: { location: { assign: (url: string) => assigns.push(url) } },
      configurable: true,
    });
    try {
      await run(assigns);
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original);
      else delete target.window;
    }
  }

  test("a 401 on upload redirects to the login page, as the JSON api does, instead of a retryable error", () =>
    withXhr((requests) =>
      withWindow(async (assigns) => {
        const out = xhrTransport.upload({ file: file("a"), account: "u", onProgress() {}, signal: new AbortController().signal });
        requests[0]!.status = 401;
        requests[0]!.responseText = JSON.stringify({ error: "unauthorized" });
        requests[0]!.onload?.();
        await expect(out).rejects.toThrow("unauthorized");
        expect(assigns).toEqual([LOGIN_PATH]);
      })));

  test("a 401 on discard redirects to the login page and still resolves", () =>
    withXhr((requests) =>
      withWindow(async (assigns) => {
        const out = xhrTransport.discard("att1", "u");
        requests[0]!.status = 401;
        requests[0]!.onload?.();
        await expect(out).resolves.toBeUndefined();
        expect(assigns).toEqual([LOGIN_PATH]);
      })));

  test("a non-401 failure on upload does not redirect", () =>
    withXhr((requests) =>
      withWindow(async (assigns) => {
        const out = xhrTransport.upload({ file: file("a"), account: "u", onProgress() {}, signal: new AbortController().signal });
        requests[0]!.status = 500;
        requests[0]!.onload?.();
        await expect(out).rejects.toThrow();
        expect(assigns).toEqual([]);
      })));

  test("a progress event without a computable length reports nothing, so the bar stays indeterminate", () =>
    withXhr((requests) => {
      const progress: (number | null)[] = [];
      xhrTransport.upload({ file: file("a"), account: "u", onProgress: (f) => progress.push(f), signal: new AbortController().signal });
      requests[0]!.upload.onprogress?.({ lengthComputable: false, loaded: 5, total: 0 } as ProgressEvent);
      requests[0]!.upload.onprogress?.({ lengthComputable: true, loaded: 0, total: 0 } as ProgressEvent);
      requests[0]!.upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 4 } as ProgressEvent);
      expect(progress).toEqual([0.75]);
    }));
});
