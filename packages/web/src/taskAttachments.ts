// Staged uploads for the New Task form (issue #157). File bytes never enter prompts, messages or JSON: the browser
// streams each File as a raw `application/octet-stream` XHR POST, and only the server's attachment id goes with
// `POST /api/tasks`. The XHR transport lives here, not on `api`: it is not a JSON api method, so the user-tools
// parity test does not list it.
import type { MeResponse } from "@orch/protocol";
import { redirectToLogin } from "./api";

/** At most this many files per task. */
export const ATTACHMENTS_MAX = 20;

/** The staged upload as `POST /api/task-attachments` answers it (`201`). The shared protocol type lands separately. */
export interface StagedAttachment {
  id: string;
  [field: string]: unknown;
}

export type AttachmentStatus = "queued" | "uploading" | "error" | "done";

/**
 * One file of the draft, in selection order. `attempt` counts uploads of this file: every transport callback carries
 * the attempt it was started for and is ignored when the live attempt has moved on, so a stale progress event, abort or
 * late response cannot touch a retry.
 */
export interface AttachmentItem {
  /** Stable row key; a retry keeps it. */
  key: string;
  file: File;
  attempt: number;
  status: AttachmentStatus;
  /**
   * 0..1 while uploading; 1 once staged. Null while the browser has not reported a computable length (yet), so the
   * UI shows an indeterminate bar instead of a false 0%.
   */
  progress: number | null;
  /** The server's id once staged; `POST /api/tasks` gets these, in this order, as `attachmentIds`. */
  id: string | null;
  error: string | null;
}

export interface UploadResult {
  id: string;
}

/** What the queue needs from the network; the browser transport is `xhrTransport`, tests inject a fake. */
export interface AttachmentTransport {
  /** `POST /api/task-attachments`; rejects when the upload failed or was aborted. */
  upload(input: { file: File; account: string; onProgress(fraction: number): void; signal: AbortSignal }): Promise<UploadResult>;
  /** `DELETE /api/task-attachments/:id` for an abandoned staged upload; best effort, never rejects. */
  discard(id: string, account: string): Promise<void>;
}

/** The account a draft belongs to (`user.id`, or `none` with auth disabled); sent as `X-Orch-Account`, never a credential. */
export type Account = string;

/** `Content-Disposition: attachment; filename*=UTF-8''<RFC 5987 percent-encoded name>`. */
export function contentDisposition(name: string): string {
  return `attachment; filename*=UTF-8''${rfc5987(name)}`;
}

// attr-char of RFC 5987 §3.2: ALPHA / DIGIT / "!" / "#" / "$" / "&" / "+" / "-" / "." / "^" / "_" / "`" / "|" / "~"
const ATTR_CHARS = new Set("!#$&+-.^_`|~".split(""));

/** RFC 5987 ext-value: attr-char as is, every other UTF-8 byte of `value` as `%XX`. */
export function rfc5987(value: string): string {
  return Array.from(new TextEncoder().encode(value), (byte) => {
    const char = String.fromCharCode(byte);
    const plain = /[A-Za-z0-9]/.test(char) || ATTR_CHARS.has(char);
    return plain ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
}

/**
 * `X-Orch-Account` of the signed-in account: the user's id, or the literal `none` with auth disabled (`/api/me`
 * answers no user then). Null while the account is unknown, so nothing is uploaded or created for it: before `/api/me`
 * answered, and also for a signed-out session in an auth-enabled mode, which is not the `none` account. The server
 * answers 401 on `/api/*` before that state can show, so this guards the function on its own.
 */
export function accountOf(me: MeResponse | undefined): Account | null {
  if (me === undefined) return null;
  if (me.user !== null) return me.user.id;
  return me.authMode === "none" ? "none" : null;
}

export class UploadAbortedError extends Error {
  constructor() {
    super("Upload cancelled");
    this.name = "UploadAbortedError";
  }
}

function statusError(xhr: { status: number; statusText: string; responseText: string }): Error {
  let detail: string | null = null;
  try {
    const body = JSON.parse(xhr.responseText) as { error?: unknown } | null;
    detail = typeof body?.error === "string" ? body.error : null;
  } catch {
    detail = null;
  }
  return new Error(detail ?? `Upload failed (${xhr.status} ${xhr.statusText || "error"})`);
}

/** The browser transport: raw XHR, because `fetch` reports no upload progress. */
export const xhrTransport: AttachmentTransport = {
  upload({ file, account, onProgress, signal }) {
    const { promise, resolve, reject } = Promise.withResolvers<UploadResult>();
    const xhr = new XMLHttpRequest();
    let done = false;
    const finish = (run: () => void) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      run();
    };
    const onAbort = () => {
      xhr.abort();
      finish(() => reject(new UploadAbortedError()));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return promise;
    }
    xhr.open("POST", "/api/task-attachments", true);
    // Same origin only: the session cookie authorizes the upload, so the browser must send it as is.
    xhr.withCredentials = false;
    xhr.onabort = () => finish(() => reject(new UploadAbortedError()));
    xhr.onerror = () => finish(() => reject(new Error("Upload failed (network error)")));
    xhr.ontimeout = () => finish(() => reject(new Error("Upload failed (timeout)")));
    xhr.onload = () => {
      // An expired session is not a retryable upload error: leave for the login page, as the JSON api does.
      if (xhr.status === 401) redirectToLogin();
      if (xhr.status !== 201) return finish(() => reject(statusError(xhr)));
      let body: unknown;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        return finish(() => reject(new Error("Upload failed: the server's answer was not JSON")));
      }
      const id = (body as { id?: unknown } | null)?.id;
      if (typeof id !== "string" || id === "") return finish(() => reject(new Error("Upload failed: the server sent no attachment id")));
      finish(() => resolve({ id }));
    };
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) onProgress(ev.loaded / ev.total);
    };
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("Content-Disposition", contentDisposition(file.name));
    xhr.setRequestHeader("X-Orch-Account", account);
    // The File is handed over unread: the browser streams it from disk, so multi-gigabyte files take bounded memory.
    xhr.send(file);
    return promise;
  },

  discard(id, account) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const xhr = new XMLHttpRequest();
    xhr.open("DELETE", `/api/task-attachments/${encodeURIComponent(id)}`, true);
    xhr.setRequestHeader("X-Orch-Account", account);
    xhr.onload = () => {
      if (xhr.status === 401) redirectToLogin();
      resolve();
    };
    xhr.onerror = () => reject(new Error(`Discarding ${id} failed`));
    // Best effort: an abandoned upload is left for the server to expire.
    xhr.send();
    return promise.catch(() => undefined);
  },
};

export interface UploadQueueEvents {
  /** An item changed; the UI re-reads `list()`. */
  changed(): void;
  /** A staged upload left the draft (removed, or the queue was reset or disposed); its id is discarded best effort. */
  discarded(id: string, account: Account): void;
}

export interface UploadQueue {
  /** The items in selection order, as fresh objects the UI can hold on to. */
  list(): AttachmentItem[];
  /** Adds files in selection order, stopping at `ATTACHMENTS_MAX`; returns how many were added. */
  add(files: readonly File[]): number;
  /**
   * Binds the draft to `account`. The first account starts the queued uploads. A different account afterwards means
   * the user switched accounts under this draft: every file is dropped and its staged id discarded, so a draft is
   * never finished under another account than the one it was started with. While a create is in flight the switch
   * is remembered, not applied: the ids may be the task's by now. It is applied when `unclaim` reports that the
   * create was refused; after `release` there is nothing left to apply it to.
   */
  setAccount(account: Account): void;
  /** Cancels an upload and drops the file; a staged upload is discarded. */
  remove(key: string): void;
  /** Starts a new attempt for a failed or cancelled file. */
  retry(key: string): void;
  /**
   * Aborts every upload and discards every staged id (the draft was abandoned). A disposed queue takes nothing
   * any more.
   */
  dispose(): void;
  /**
   * The create with the staged ids is sent. While claimed the queue takes no `add`, `remove` or `retry`, and a
   * `dispose` meanwhile (the form unmounted) discards nothing: the ids may already be the task's. Returns the staged
   * ids of this moment in selection order: these are the ones the create must send, so the queue and the create
   * agree on exactly which ids were claimed. Already claimed: an empty list, since no second create sends ids.
   */
  claim(): string[];
  /**
   * The task was created with the ids `claim` returned: those are the server's now and are not discarded. Any
   * other staged id, from an upload that finished after the claim, was part of no create and is discarded best
   * effort under the account it was uploaded with. Aborts what is still uploading and forgets everything; a
   * released queue takes nothing any more. It also settles a queue that was disposed while claimed: the outcome
   * arrives after the form is gone.
   */
  release(): void;
  /**
   * The server refused the create, so the staged ids are certainly not the task's: the controls work again. On a
   * queue disposed while claimed (the form is gone) the ids are discarded instead, under the account they were
   * staged with, so they do not wait for expiry.
   */
  unclaim(): void;
  /** True while claimed: the form shows the attachment controls as disabled. */
  readonly claimed: boolean;
  /** True after `dispose` or `release`. */
  readonly disposed: boolean;
  /**
   * Runs `listener` now and on every `changed` of the queue, until the returned function is called. A disposed
   * queue reports once more on `release` or `unclaim`, then never again.
   */
  subscribe(listener: () => void): () => void;
}

/**
 * Uploads a draft's files one after another (a multi-gigabyte upload must not share the connection with its
 * neighbours) and owns the `AttachmentItem`s by key. Every transport callback is matched against the attempt it was
 * started for; `settle` ignores one whose item is gone or whose attempt moved on.
 */
export function createUploadQueue(transport: AttachmentTransport, events: UploadQueueEvents): UploadQueue {
  const items = new Map<string, AttachmentItem>();
  const running = new Map<string, { attempt: number; abort: AbortController }>();
  let nextKey = 0;
  let disposed = false;
  let claimed = false;
  /** The ids `claim` returned, the ones the create sent; released as the task's, any other staged id is discarded. */
  let claimedIds: readonly string[] = [];
  /** An account change that arrived while claimed; applied by `unclaim`, dropped by `release`. */
  let deferredAccount: Account | null = null;
  const listeners = new Set<() => void>();
  /** The account of the draft; set with the first `add` and never changed, so a draft started under one account is
   * not finished under another (the server compares it with the session it sees). */
  let account: Account | null = null;

  const changed = () => {
    events.changed();
    for (const listener of listeners) listener();
  };

  /** Applies `patch` to the item of this attempt; false when the item is gone or its attempt moved on. */
  const settle = (key: string, attempt: number, patch: Partial<AttachmentItem>): boolean => {
    const item = items.get(key);
    // Not this attempt: removed, retried or disposed meanwhile.
    if (!item || item.attempt !== attempt) return false;
    Object.assign(item, patch);
    changed();
    return true;
  };

  /** Discards every staged id. Only called with an account set: nothing is staged without one. */
  const discardAll = (owner: Account): void => {
    for (const item of items.values()) if (item.id) events.discarded(item.id, owner);
    items.clear();
  };

  const pump = (): void => {
    // Without an account nothing is uploaded: the files stay queued until `setAccount` brings one. One upload at a
    // time: while one is running the next queued file waits for it, however many files were picked meanwhile.
    if (disposed || account === null || running.size > 0) return;
    for (const [key, item] of items) {
      if (item.status !== "queued") continue;
      const attempt = item.attempt;
      const owner = account;
      const abort = new AbortController();
      running.set(key, { attempt, abort });
      settle(key, attempt, { status: "uploading", progress: null, error: null });
      // A transport may throw synchronously (a bad header value, a closed page); that is a failed attempt like any
      // other, so the row gets its Retry instead of staying at "Uploading" forever.
      const started = Promise.resolve().then(() =>
        transport.upload({ file: item.file, account: owner, signal: abort.signal, onProgress: (f) => settle(key, attempt, { progress: f }) }),
      );
      const done = (run: () => void) => {
        if (running.get(key)?.attempt === attempt) running.delete(key);
        run();
        pump();
      };
      void started.then(
        (result) =>
          done(() => {
            if (settle(key, attempt, { status: "done", progress: 1, id: result.id, error: null })) return;
            // The row is gone or retried meanwhile: the server staged this id for nobody, so it is not leaked.
            events.discarded(result.id, owner);
          }),
        (err: unknown) =>
          done(() =>
            settle(key, attempt, {
              status: "error",
              progress: null,
              error: err instanceof UploadAbortedError ? "Upload cancelled" : err instanceof Error ? err.message : String(err),
            }),
          ),
      );
      return;
    }
  };

  const cancel = (key: string): void => {
    const run = running.get(key);
    if (!run) return;
    running.delete(key);
    run.abort.abort();
  };

  const setAccount = (nowAccount: Account): void => {
    // Back to the draft's own account before the create settled: a switch stored meanwhile is void, or the draft
    // would move to another account after a refusal although the session is this one.
    if (nowAccount === account) {
      deferredAccount = null;
      return;
    }
    // A create is in flight with the ids as they were: the switch waits for its outcome, since dropping the
    // draft now would discard ids that may be the task's already.
    if (claimed) {
      deferredAccount = nowAccount;
      return;
    }
    if (account !== null) {
      // Another account under this draft: its files belong to the old one, so drop them and discard their ids.
      // The new account owns nothing here; the user picks again.
      for (const key of [...running.keys()]) cancel(key);
      discardAll(account);
    }
    account = nowAccount;
    changed();
    pump();
  };

  return {
    get disposed() {
      return disposed;
    },
    get claimed() {
      return claimed;
    },
    list: () => [...items.values()].map((item) => ({ ...item })),

    subscribe(listener) {
      listeners.add(listener);
      listener();
      return () => {
        listeners.delete(listener);
      };
    },

    add(files) {
      // A create is in flight with the ids as they were: the draft is frozen until it settles.
      if (disposed || claimed) return 0;
      let added = 0;
      for (const file of files) {
        if (items.size >= ATTACHMENTS_MAX) break;
        const key = `${nextKey++}`;
        items.set(key, { key, file, attempt: 1, status: "queued", progress: null, id: null, error: null });
        added += 1;
      }
      changed();
      pump();
      return added;
    },

    setAccount,

    remove(key) {
      if (disposed || claimed) return;
      const item = items.get(key);
      // The account is set before any upload starts, so a staged id always has one to discard under.
      if (item?.id) events.discarded(item.id, account!);
      cancel(key);
      items.delete(key);
      changed();
      pump();
    },

    retry(key) {
      const item = items.get(key);
      if (disposed || claimed || !item || item.status !== "error") return;
      item.attempt += 1;
      item.status = "queued";
      item.progress = null;
      item.error = null;
      changed();
      pump();
    },

    claim() {
      if (disposed || claimed) return [];
      // The create sends these and no others; an id that arrives later is not part of it (see `release`).
      claimedIds = attachmentIds([...items.values()]);
      claimed = true;
      changed();
      return [...claimedIds];
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const key of [...running.keys()]) cancel(key);
      // Claimed: the ids may be the task's by now, so the draft is kept until the create's outcome is known
      // (`release` forgets them, `unclaim` discards them). An unclaimed draft's ids are nobody's: discarded here.
      if (claimed) return;
      if (account !== null) discardAll(account);
      items.clear();
    },

    release() {
      if (disposed && !claimed) return;
      // The claimed ids are the task's. An id staged after the claim was in no create: it belongs to nobody, so it
      // is not left on the server.
      if (account !== null) {
        for (const item of items.values()) {
          if (item.id !== null && !claimedIds.includes(item.id)) events.discarded(item.id, account);
        }
      }
      disposed = true;
      claimed = false;
      claimedIds = [];
      deferredAccount = null;
      for (const key of [...running.keys()]) cancel(key);
      items.clear();
      changed();
    },

    unclaim() {
      if (!claimed) return;
      claimed = false;
      changed();
      if (disposed) {
        // The form is gone: nobody will pick again here, so the ids are not left staged on the server.
        if (account !== null) discardAll(account);
        deferredAccount = null;
        return;
      }
      if (deferredAccount !== null) {
        const next = deferredAccount;
        deferredAccount = null;
        setAccount(next);
      }
    },
  };
}

/**
 * Whether a failed `POST /api/tasks` definitely did not create the task, so its staged ids are still the draft's.
 * Only a server answer that refused the request proves that: a network error, a timeout or a 5xx may have reached the
 * server, which may have claimed the ids before the answer was lost. So may a 408 or a 429: those are answered
 * after a request timeout or by a rate limit, which an intermediary can send after it forwarded the request, so the
 * task may exist even though the client saw a 4xx. `status` is that of the `ApiRequestError`, or null for any other
 * error.
 */
export function createDefinitelyRefused(status: number | null): boolean {
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** The staged ids in selection order; `POST /api/tasks` sends them only when there are any. */
export function attachmentIds(items: readonly AttachmentItem[]): string[] {
  return items.flatMap((i) => (i.status === "done" && i.id !== null ? [i.id] : []));
}

/** No file is waiting, uploading or failed: the form may be submitted. */
export function attachmentsSettled(items: readonly AttachmentItem[]): boolean {
  return items.every((i) => i.status === "done");
}

/** A readable size: `12 B`, `1.5 KiB`, `3.2 MiB`, `1.0 GiB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
