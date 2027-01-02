// Staged task attachments (issue #157): files a user uploads for a task before the task exists. The bytes are streamed
// to `<dataDir>/attachments/<id>` (private permissions; the server-generated ULID is the file name, so an untrusted
// name never becomes a path) and only their metadata is in SQLite (`task_attachments`): owner, the name as sent, the
// size, and the task that claimed the file. Nothing here puts bytes or names into a prompt, a message or a model's
// context, and nothing serves a file: a later slice hands a task's files to its runs (`forTask`, `pathOf`).
// A file is claimed by the task that names it at creation (`claimForTask`, in that task's transaction), so a file is
// claimed exactly once and a failed creation claims nothing. Staged files nobody claimed expire, and the sweep
// removes what a crash left behind, never a file a task claimed or an upload still in flight.
import { chmod, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, gt, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import type { AttachmentsConfig } from "./config";
import { schema, type Db, type Tx } from "./db";
import type { TaskAttachmentRecord } from "./db/schema";

const { taskAttachments } = schema;

/** A staged attachment as its owner sees it: what was sent (name, size) and the id to name it in `attachmentIds`. */
export interface StagedAttachment {
  id: string;
  name: string;
  size: number;
}

/** Why an upload was refused, with the status the route answers. */
export class AttachmentError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 | 500 | 507,
  ) {
    super(message);
    this.name = "AttachmentError";
  }
}

/** Longest accepted file name, in UTF-16 code units. A display name here (never a path), which most file systems also take. */
const NAME_MAX = 255;
const ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * The file name of a `Content-Disposition` header as the web client sends it: `filename*=UTF-8''<percent-encoded>`
 * (RFC 5987), else the ASCII `filename="…"` fallback. Untrusted: the result is stored and shown, never used as a
 * path. Null when the header is missing or malformed, or the name is empty, longer than `NAME_MAX`, a relative path
 * (`.`/`..`), or contains a path separator or a control character.
 */
export function parseAttachmentName(header: string | undefined): string | null {
  if (header === undefined) return null;
  const extended = /(?:^|;)\s*filename\*\s*=\s*utf-8''([^;]*)/i.exec(header);
  let name: string;
  if (extended) {
    try {
      name = decodeURIComponent(extended[1]!);
    } catch {
      return null;
    }
  } else {
    const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i.exec(header);
    if (!plain) return null;
    name = plain[1] !== undefined ? plain[1].replace(/\\(.)/g, "$1") : plain[2]!.trim();
  }
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > NAME_MAX || trimmed === "." || trimmed === ".." || /[\u0000-\u001f\u007f/\\]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function humanBytes(n: number): string {
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  return n % gib === 0 ? `${n / gib} GiB` : n % mib === 0 ? `${n / mib} MiB` : `${n} bytes`;
}

/** Owner of a row in the maps below; the shared owner of `auth.mode === "none"` (`null`) gets a key no user id can be. */
const ownerKey = (owner: string | null): string => owner ?? "\u0000";

export interface StageInput {
  /** The request body; null when the client sent none (an empty file). */
  stream: ReadableStream<Uint8Array> | null;
  /** Checked by `parseAttachmentName`: untrusted display name. */
  name: string;
  ownerUserId: string | null;
  /** `Content-Length` when the client sent one; null for a chunked body. */
  contentLength: number | null;
}

export interface AttachmentServiceDeps {
  db: Db;
  config: AttachmentsConfig;
  /** Absolute; attachments live in `<dataDir>/attachments`. */
  dataDir: string;
  /** Clock of the staging expiry and the sweep (tests inject one). */
  now?: () => number;
  /** How the sweep looks a stored file up; the real `stat` unless a test injects a failing one. */
  stat?: (path: string) => Promise<unknown>;
  /** How a staged file is opened for writing; the real `open` unless a test injects a handle that fails on close. */
  openFile?: typeof open;
}

export class AttachmentService {
  readonly dir: string;
  private readonly now: () => number;
  private readonly statFile: (path: string) => Promise<unknown>;
  private readonly openFile: typeof open;
  /** Bytes of uploads in flight per owner that are not in `task_attachments` yet; reserved before the first byte. */
  private readonly pending = new Map<string, number>();
  /** Uploads in flight per owner; reserved with the bytes, so a body that announces none cannot pile up. */
  private readonly uploading = new Map<string, number>();
  /**
   * Staged bytes per owner as stored, with the moment the sum stops holding: the expiry of the earliest row it
   * counted. Read lazily and dropped on every change, so a rolled-back claim never sticks; an entry is used only
   * while `now` is below `validUntil`, since a row that expires after the sum was taken frees its bytes at once.
   */
  private readonly staged = new Map<string, { total: number; validUntil: number }>();
  /** Files being written: whole only once their row exists, so the sweep leaves them alone. */
  private readonly inFlight = new Set<string>();
  private timer: Timer | null = null;
  private sweeping: Promise<void> | null = null;

  constructor(private readonly deps: AttachmentServiceDeps) {
    this.dir = join(deps.dataDir, "attachments");
    this.now = deps.now ?? Date.now;
    this.statFile = deps.stat ?? ((path) => stat(path));
    this.openFile = deps.openFile ?? open;
  }

  /** Creates the directory (private to the server's user) and removes what an earlier process or a crash left behind. */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    await this.sweep();
  }

  /** Removes expired staged files and orphans now and then every `sweepIntervalMs`. */
  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.sweep().catch((err) => console.warn(`[attachments] sweep failed: ${err instanceof Error ? err.message : String(err)}`));
    }, this.deps.config.sweepIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** Absolute path of the stored bytes of attachment `id`; for code acting for the task that owns it, never a route. */
  pathOf(id: string): string {
    return join(this.dir, id);
  }

  /**
   * The task's attachments in the order they were staged: metadata for the task's runs, not a REST response. Ids
   * generated in one millisecond are not in generation order, so `rowid` (insertion order) decides between them.
   */
  forTask(taskId: string): TaskAttachmentRecord[] {
    return this.deps.db
      .select()
      .from(taskAttachments)
      .where(eq(taskAttachments.taskId, taskId))
      .orderBy(taskAttachments.createdAt, sql`rowid`)
      .all();
  }

  /**
   * Streams `stream` to a private file and stores its metadata as staged by `ownerUserId`. Nothing is buffered whole:
   * one chunk is in memory at a time and the next one is read only once this one is on disk, so a slow disk holds the
   * sender back and a multi-GiB file costs no RAM. A sent `contentLength` is reserved before the first byte and must
   * match what arrived (a client that hangs up mid-upload looks to the server like one that finished). Every refusal
   * leaves no file, row or reservation behind; an `AttachmentError` names the limit, anything else is a storage failure.
   */
  async stage(input: StageInput): Promise<StagedAttachment> {
    const { config, db } = this.deps;
    const owner = ownerKey(input.ownerUserId);
    const { contentLength } = input;
    if (contentLength !== null && contentLength > config.maxFileBytes) {
      throw new AttachmentError(`file is larger than the limit of ${humanBytes(config.maxFileBytes)}`, 413);
    }
    // From the check to the reservation nothing awaits, so concurrent uploads of one owner cannot all pass it.
    let held = contentLength ?? 0;
    if (this.stagedBytes(owner) + (this.pending.get(owner) ?? 0) + held > config.quotaBytes) {
      throw new AttachmentError(`staging quota of ${humanBytes(config.quotaBytes)} exceeded`, 507);
    }
    if ((this.uploading.get(owner) ?? 0) >= config.maxConcurrentUploads) {
      throw new AttachmentError(`at most ${config.maxConcurrentUploads} uploads at once`, 507);
    }
    this.pending.set(owner, (this.pending.get(owner) ?? 0) + held);
    this.uploading.set(owner, (this.uploading.get(owner) ?? 0) + 1);
    const id = ulid();
    const path = this.pathOf(id);
    this.inFlight.add(id);
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let size = 0;
    try {
      const handle = await this.openFile(path, "wx", 0o600);
      // A failed close is a failed upload: storage can report `ENOSPC` or `EIO` only here, after every write
      // succeeded. The body's own error keeps precedence, since a `finally` that throws would replace it.
      let failed = false;
      try {
        if (input.stream !== null) {
          reader = input.stream.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > config.maxFileBytes) {
              throw new AttachmentError(`file is larger than the limit of ${humanBytes(config.maxFileBytes)}`, 413);
            }
            if (contentLength === null) {
              // Without a length the upload counts against the quota as it arrives.
              this.pending.set(owner, (this.pending.get(owner) ?? 0) + value.byteLength);
              held += value.byteLength;
              if (this.stagedBytes(owner) + this.pending.get(owner)! > config.quotaBytes) {
                throw new AttachmentError(`staging quota of ${humanBytes(config.quotaBytes)} exceeded`, 507);
              }
            }
            for (let offset = 0; offset < value.byteLength; ) {
              const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
              if (bytesWritten === 0) throw new Error("write made no progress");
              offset += bytesWritten;
            }
          }
        }
        if (contentLength !== null && size !== contentLength) {
          throw new AttachmentError("upload incomplete: fewer bytes arrived than the Content-Length announced", 400);
        }
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        if (failed) await handle.close().catch(() => {});
        else await handle.close();
      }
      const now = this.now();
      db.insert(taskAttachments)
        .values({ id, ownerUserId: input.ownerUserId, name: input.name, size, taskId: null, createdAt: now, expiresAt: now + config.stagingTtlMs })
        .run();
      const cached = this.staged.get(owner);
      if (cached !== undefined) this.staged.set(owner, { total: cached.total + size, validUntil: Math.min(cached.validUntil, now + config.stagingTtlMs) });
      return { id, name: input.name, size };
    } catch (err) {
      await reader?.cancel().catch(() => {});
      await rm(path, { force: true }).catch(() => {});
      if (err instanceof AttachmentError) throw err;
      // Bun.serve's own request limit (`maxRequestBodySize`, one byte over the file limit) ends the body stream with this
      // error when read; it is the backstop behind the limit checked above, and means the same to the client.
      if (err instanceof Error && err.message.includes("maxRequestBodySize")) {
        throw new AttachmentError(`file is larger than the limit of ${humanBytes(config.maxFileBytes)}`, 413);
      }
      // The client went away mid-body: nothing to answer, nothing to look at on the disk.
      if (err instanceof Error && err.message === "The connection was closed.") throw new AttachmentError("upload aborted", 400);
      console.warn(`[attachments] staging failed: ${err instanceof Error ? err.message : String(err)}`);
      const code = (err as { code?: unknown } | null)?.code;
      const full = code === "ENOSPC" || code === "EDQUOT";
      throw new AttachmentError(full ? "not enough storage space" : "storing the file failed", full ? 507 : 500);
    } finally {
      const left = (this.pending.get(owner) ?? 0) - held;
      if (left > 0) this.pending.set(owner, left);
      else this.pending.delete(owner);
      const uploads = (this.uploading.get(owner) ?? 1) - 1;
      if (uploads > 0) this.uploading.set(owner, uploads);
      else this.uploading.delete(owner);
      this.inFlight.delete(id);
    }
  }

  /**
   * Deletes the staged attachment `id` of `ownerUserId`: false when there is no such one (unknown, another owner's,
   * expired or already claimed by a task), which is what the route reports as not found. The row goes first, so the
   * sweep never sees a staged row without its file.
   */
  async remove(id: string, ownerUserId: string | null): Promise<boolean> {
    const staged = and(this.stagedOf(ownerUserId), eq(taskAttachments.id, id));
    if (!ID_RE.test(id) || this.deps.db.select({ id: taskAttachments.id }).from(taskAttachments).where(staged).get() === undefined) return false;
    this.deps.db.delete(taskAttachments).where(staged).run();
    this.staged.delete(ownerKey(ownerUserId));
    await rm(this.pathOf(id), { force: true });
    return true;
  }

  /**
   * The rows of `ownerUserId` that are still staged: not claimed by a task and not expired. Expiry is checked here as
   * `claimForTask` and the sweep check it, so an expired file is nobody's to delete or claim; the sweep removes it.
   */
  private stagedOf(ownerUserId: string | null): SQL | undefined {
    return and(this.ownedBy(ownerUserId), isNull(taskAttachments.taskId), gt(taskAttachments.expiresAt, this.now()));
  }

  /**
   * Makes the staged attachments `ids` of `ownerUserId` the task `taskId`'s, inside `tx`, and returns how many that
   * were: a row must be its owner's, still staged and not expired. The caller makes the count match the ids or throws,
   * which rolls the whole transaction back, so all are claimed or none. Runs in the task's creation transaction, before
   * its manager starts.
   */
  claimForTask(tx: Tx, taskId: string, ids: readonly string[], ownerUserId: string | null): number {
    const distinct = [...new Set(ids)];
    if (distinct.length === 0) return 0;
    // Read and write in one synchronous pass, so between them no other request can claim, expire or delete a row.
    const claimable = and(this.stagedOf(ownerUserId), inArray(taskAttachments.id, distinct));
    const found = tx.select({ id: taskAttachments.id }).from(taskAttachments).where(claimable).all().length;
    tx.update(taskAttachments).set({ taskId }).where(claimable).run();
    // Dropped, not decremented: whether the transaction commits or rolls back, the next upload reads the truth.
    this.staged.delete(ownerKey(ownerUserId));
    return found;
  }

  /**
   * Removes expired staged attachments (row and file), staged rows whose file is gone, and files without a row (a crash
   * between writing a file and its row). Files being uploaded and everything a task claimed stays. A storage error is
   * never taken for a missing file: the row and the file stay as they are until a sweep can look at them again.
   */
  sweep(): Promise<void> {
    return (this.sweeping ??= this.sweepOnce().finally(() => {
      this.sweeping = null;
    }));
  }

  private async sweepOnce(): Promise<void> {
    const { db } = this.deps;
    const now = this.now();
    // `expiresAt <= now` is what `stagedOf` refuses (a row is staged only while `expiresAt > now`), so a sweep at the
    // exact moment of expiry removes a file that is already unusable instead of leaving it until the next sweep.
    const expired = db
      .select({ id: taskAttachments.id, ownerUserId: taskAttachments.ownerUserId })
      .from(taskAttachments)
      .where(and(isNull(taskAttachments.taskId), lte(taskAttachments.expiresAt, now)))
      .all();
    for (const row of expired) {
      db.delete(taskAttachments)
        .where(and(eq(taskAttachments.id, row.id), isNull(taskAttachments.taskId), lte(taskAttachments.expiresAt, now)))
        .run();
      this.staged.delete(ownerKey(row.ownerUserId));
      await rm(this.pathOf(row.id), { force: true });
    }
    // A file without a row (a crash between writing the file and its row) goes; one with a row stays, claimed or staged.
    // The directory is what is walked, so this costs what is on disk, not what the table has accumulated over time.
    // A directory that cannot be read is an error, not an empty one: the next sweep looks again.
    for (const file of await readdir(this.dir)) {
      if (!ID_RE.test(file) || this.inFlight.has(file)) continue;
      const row = db.select({ id: taskAttachments.id }).from(taskAttachments).where(eq(taskAttachments.id, file)).get();
      if (row === undefined) await rm(this.pathOf(file), { force: true });
    }
    const stagedRows = db
      .select({ id: taskAttachments.id, ownerUserId: taskAttachments.ownerUserId })
      .from(taskAttachments)
      .where(isNull(taskAttachments.taskId))
      .all();
    for (const row of stagedRows) {
      // A staged row without a file (lost with a crash between the two writes, or removed by hand) is dropped: a claimed
      // one keeps the task's record, and the later runner slice reports the file missing. Only a file that is really
      // gone counts (`ENOENT`, or `ENOTDIR` when a path element is no directory); any other error, such as `EIO`,
      // `EACCES` or `EMFILE`, says nothing about the file, so the row stays and the next sweep looks again.
      const missing = await this.statFile(this.pathOf(row.id)).then(
        () => false,
        (err: unknown) => {
          const code = (err as { code?: unknown } | null)?.code;
          if (code === "ENOENT" || code === "ENOTDIR") return true;
          console.warn(`[attachments] sweep could not look at ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        },
      );
      if (!missing) continue;
      db.delete(taskAttachments).where(and(eq(taskAttachments.id, row.id), isNull(taskAttachments.taskId))).run();
      this.staged.delete(ownerKey(row.ownerUserId));
    }
  }

  /** `task_attachments.owner_user_id = owner` (`IS NULL` for the shared owner of `auth.mode === "none"`). */
  private ownedBy(owner: string | null): SQL {
    return owner === null ? isNull(taskAttachments.ownerUserId) : eq(taskAttachments.ownerUserId, owner);
  }

  private stagedBytes(owner: string): number {
    const now = this.now();
    const cached = this.staged.get(owner);
    if (cached !== undefined && now < cached.validUntil) return cached.total;
    // An expired row nobody claimed frees its quota at once, not only once the sweep removes it: its owner can
    // neither use it nor upload over it in the meantime otherwise. The sum holds until the earliest of the rows it
    // counted expires (`Number.MAX_SAFE_INTEGER` when there are none).
    const row = this.deps.db
      .select({
        total: sql<number>`coalesce(sum(${taskAttachments.size}), 0)`,
        validUntil: sql<number>`coalesce(min(${taskAttachments.expiresAt}), ${Number.MAX_SAFE_INTEGER})`,
      })
      .from(taskAttachments)
      .where(and(this.ownedBy(owner === "\u0000" ? null : owner), isNull(taskAttachments.taskId), gt(taskAttachments.expiresAt, now)))
      .get();
    const next = { total: row?.total ?? 0, validUntil: row?.validUntil ?? Number.MAX_SAFE_INTEGER };
    this.staged.set(owner, next);
    return next.total;
  }
}
